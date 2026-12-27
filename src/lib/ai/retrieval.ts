import { getDb } from "@/lib/db";
import { chunks, documents } from "@/lib/db/schema";
import { and, asc, cosineDistance, desc, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { embedTexts } from "./embeddings";
import { formatDocDate } from "@/lib/utils";
import type { DocKind } from "@/lib/db/schema";
import { searchKinds, titleHints } from "./lookup";

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  source: string;
  docKind: DocKind;
  docDate: string;
  series: string | null;
  /** False when a newer document in the same series exists. */
  latestInSeries: boolean;
  content: string;
  similarity: number;
  matchedQuery: string;
  matchedBy: "vector" | "keyword" | "both";
  /** Pulled in because the question named this file. */
  forced?: boolean;
}

export interface RetrieveOptions {
  /** One or more short searches; results are merged. */
  queries: string[];
  /** Total chunks returned across all queries. */
  k?: number;
  /** Return older versions in a series as well as the newest. */
  includeHistory?: boolean;
  /** Only documents dated on or before this; newest version as of then. */
  asOf?: Date;
  /** Restrict to these kinds. Ledger and dataset stay out unless listed. */
  kinds?: DocKind[];
  /** Original founder question, used for kind filter and named-file coverage. */
  question?: string;
}

/** Bump when ranking changes; history and scores are in bench/enterpriserag/VERSIONS.md. */
export const SEARCH_VERSION = "2.0";

/** How many passages each search method contributes per query. */
const CANDIDATES = 24;
const PER_DOCUMENT = 3;
/**
 * Passages returned in total. There is no similarity cutoff: "close to the best hit"
 * punishes a question for having one strong match, which hid the second document of
 * multi-document questions. Measured in bench/enterpriserag.
 */
const DEFAULT_K = 15;
const RRF_K = 60;
/** Terms in more than this share of chunks carry no signal for unweighted keyword search. */
const COMMON_TERM_SHARE = 0.25;
/** BM25 index, present only where the lakebase_text extension is (see drizzle/neon-bm25.sql). */
const BM25_INDEX = "chunks_bm25_idx";
const TERM_STATS_TTL_MS = 5 * 60 * 1000;


interface TermStats {
  chunks: number;
  df: Map<string, number>;
  at: number;
}
const termStatsCache = new Map<string, TermStats>();

/** Chunk frequency of every lexeme in the org's knowledge base. */
async function termStats(orgId: string): Promise<TermStats> {
  const cached = termStatsCache.get(orgId);
  if (cached && Date.now() - cached.at < TERM_STATS_TTL_MS) return cached;
  const db = getDb();
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(chunks)
    .where(eq(chunks.orgId, orgId));
  const rows = await db.execute<{ word: string; ndoc: number }>(
    sql`select word, ndoc from ts_stat(${`select to_tsvector('english', content) from chunks where org_id = '${orgId.replace(/'/g, "")}'`})`
  );
  const stats: TermStats = {
    chunks: n,
    df: new Map(Array.from(rows as Iterable<{ word: string; ndoc: number }>).map((r) => [r.word, Number(r.ndoc)])),
    at: Date.now(),
  };
  termStatsCache.set(orgId, stats);
  return stats;
}

/** Stemmed query terms, minus those common across the corpus, OR-ed together. */
async function keywordQuery(orgId: string, q: string): Promise<string | null> {
  const db = getDb();
  const rows = await db.execute<{ lexeme: string }>(
    sql`select lexeme from unnest(to_tsvector('english', ${q}))`
  );
  const lexemes = Array.from(rows as Iterable<{ lexeme: string }>)
    .map((r) => r.lexeme)
    .filter((l) => /^[a-z0-9.]+$/.test(l) && l.length >= 2);
  if (!lexemes.length) return null;
  const stats = await termStats(orgId);
  const useful = lexemes.filter((l) => (stats.df.get(l) ?? 0) <= stats.chunks * COMMON_TERM_SHARE);
  if (!useful.length) return null;
  return useful.join(" | ");
}

let bm25Ready: Promise<boolean> | undefined;
/** Checked once per process; a failed check is retried on the next search. */
function hasBm25(): Promise<boolean> {
  bm25Ready ??= getDb()
    .execute<{ ready: boolean }>(sql`select to_regclass(${BM25_INDEX}) is not null as ready`)
    .then((rows) => Boolean(Array.from(rows as Iterable<{ ready: boolean }>)[0]?.ready))
    .catch((err) => {
      bm25Ready = undefined;
      throw err;
    });
  return bm25Ready;
}

interface DocInfo {
  id: string;
  title: string;
  source: string;
  docKind: DocKind;
  docDate: Date | null;
  datePrecision: string;
  series: string | null;
}

/** Which documents are eligible, and which are the newest in their series. */
async function eligibleDocuments(orgId: string, opts: RetrieveOptions) {
  const db = getDb();
  const docs: DocInfo[] = await db
    .select({
      id: documents.id,
      title: documents.title,
      source: documents.source,
      docKind: documents.docKind,
      docDate: documents.docDate,
      datePrecision: documents.datePrecision,
      series: documents.series,
    })
    .from(documents)
    .where(eq(documents.orgId, orgId));

  const asOf = opts.asOf?.getTime();
  const kinds = opts.kinds ?? searchKinds([opts.question, ...opts.queries].filter(Boolean).join(" "));
  const inWindow = docs.filter((d) => {
    if (asOf !== undefined && d.docDate && d.docDate.getTime() > asOf) return false;
    if (kinds.length && !kinds.includes(d.docKind)) return false;
    return true;
  });

  const newest = new Map<string, DocInfo>();
  for (const d of inWindow) {
    if (!d.series) continue;
    const cur = newest.get(d.series);
    if (!cur || (d.docDate?.getTime() ?? 0) > (cur.docDate?.getTime() ?? 0)) newest.set(d.series, d);
  }
  const latestOverall = new Map<string, DocInfo>();
  for (const d of docs) {
    if (!d.series) continue;
    const cur = latestOverall.get(d.series);
    if (!cur || (d.docDate?.getTime() ?? 0) > (cur.docDate?.getTime() ?? 0)) latestOverall.set(d.series, d);
  }

  const eligible = inWindow.filter(
    (d) => opts.includeHistory || !d.series || newest.get(d.series)?.id === d.id
  );
  const byId = new Map(docs.map((d) => [d.id, d]));
  const ids = eligible.map((d) => d.id);
  const eligibleIds = new Set(ids);
  const excluded = docs.filter((d) => !eligibleIds.has(d.id)).map((d) => d.id);
  return {
    ids,
    /** The shorter way to say which documents to search; most searches exclude few or none. */
    scope: !excluded.length
      ? undefined
      : excluded.length < ids.length
        ? notInArray(chunks.documentId, excluded)
        : inArray(chunks.documentId, ids),
    byId,
    isLatest: (d: DocInfo) => !d.series || latestOverall.get(d.series)?.id === d.id,
  };
}

interface Candidate {
  chunkId: string;
  documentId: string;
  content: string;
  similarity: number;
  score: number;
  matchedQuery: string;
  matchedBy: "vector" | "keyword" | "both";
  /** Added because the question named the file, not because it ranked. */
  forced?: boolean;
}

async function searchOne(
  orgId: string,
  documentScope: SQL | undefined,
  query: string,
  embedding: number[]
): Promise<Candidate[]> {
  const db = getDb();
  const scope = and(eq(chunks.orgId, orgId), documentScope);
  const distance = cosineDistance(chunks.embedding, embedding);
  const fields = {
    chunkId: chunks.id,
    documentId: chunks.documentId,
    content: chunks.content,
    distance: sql<number>`${distance}`.as("distance"),
  };
  const words = sql`to_tsvector('english', ${chunks.content})`;

  const vectorSearch = db.transaction(async (tx) => {
    // The index is shared by every org. Keep scanning until enough rows pass the filter.
    await tx.execute(sql`set local hnsw.iterative_scan = strict_order`);
    return tx.select(fields).from(chunks).where(scope).orderBy(asc(distance)).limit(CANDIDATES);
  });

  const keywordSearch = (async () => {
    if (await hasBm25()) {
      const score = sql`${words} <@> to_bm25query(to_tsvector('english', ${query}), ${BM25_INDEX})`;
      return db.transaction(async (tx) => {
        // Apply the org filter before ranking, or a small org could be crowded out.
        await tx.execute(sql`set local lakebase_bm25.prefilter = on`);
        return tx
          .select({ ...fields, score: sql<number>`${score}`.as("score") })
          .from(chunks)
          .where(scope)
          .orderBy(asc(score))
          .limit(CANDIDATES);
      });
    }
    const tsquery = await keywordQuery(orgId, query);
    if (!tsquery) return [];
    return db
      .select(fields)
      .from(chunks)
      .where(and(scope, sql`${words} @@ to_tsquery('simple', ${tsquery})`))
      .orderBy(desc(sql`ts_rank(${words}, to_tsquery('simple', ${tsquery}))`))
      .limit(CANDIDATES);
  })();

  const [vectorRows, keywordRows] = await Promise.all([vectorSearch, keywordSearch]);
  return fuse(query, vectorRows, keywordRows);
}

interface Row {
  chunkId: string;
  documentId: string;
  content: string;
  distance: number;
}

/**
 * Reciprocal rank fusion. The two methods score on different scales, so only positions
 * are combined; a passage found by both adds its points from each.
 */
function fuse(query: string, vectorRows: Row[], keywordRows: Row[]): Candidate[] {
  const merged = new Map<string, Candidate>();
  const add = (rows: Row[], matchedBy: "vector" | "keyword") =>
    rows.forEach((row, rank) => {
      const points = 1 / (RRF_K + rank);
      const prior = merged.get(row.chunkId);
      if (prior) {
        prior.score += points;
        prior.matchedBy = "both";
        return;
      }
      merged.set(row.chunkId, {
        chunkId: row.chunkId,
        documentId: row.documentId,
        content: row.content,
        similarity: 1 - Number(row.distance),
        score: points,
        matchedQuery: query,
        matchedBy,
      });
    });
  add(vectorRows, "vector");
  add(keywordRows, "keyword");
  return Array.from(merged.values()).sort((a, b) => b.score - a.score);
}

/** Pull one chunk from each file the question named, even when similarity is low. */
async function coverNamed(
  orgId: string,
  eligibleIds: string[],
  byId: Map<string, DocInfo>,
  picked: Map<string, Candidate>,
  perDoc: Map<string, number>,
  question: string,
  queries: string[]
): Promise<Array<{ documentTitle: string; dated: string; reason: string }>> {
  const blob = [question, ...queries].join(" ");
  const hints = titleHints(blob);
  if (!hints.length) return [];
  const eligible = new Set(eligibleIds);
  const wanted = Array.from(byId.values()).filter((d) => {
    if (!eligible.has(d.id)) return false;
    return hints.some((h) => d.title.toLowerCase().includes(h.toLowerCase().slice(0, 12)));
  });
  const db = getDb();
  const silent: Array<{ documentTitle: string; dated: string; reason: string }> = [];
  const terms = blob.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 3);

  for (const doc of wanted) {
    if ((perDoc.get(doc.id) ?? 0) > 0) continue;
    const rows = await db
      .select({
        chunkId: chunks.id,
        documentId: chunks.documentId,
        content: chunks.content,
      })
      .from(chunks)
      .where(and(eq(chunks.orgId, orgId), eq(chunks.documentId, doc.id)))
      .orderBy(asc(chunks.chunkIndex))
      .limit(4);
    if (!rows.length) continue;
    const hit =
      rows.find((r) => terms.some((t) => r.content.toLowerCase().includes(t))) ?? rows[0];
    const mentions = terms.some((t) => hit.content.toLowerCase().includes(t));
    picked.set(hit.chunkId, {
      chunkId: hit.chunkId,
      documentId: doc.id,
      content: hit.content,
      similarity: mentions ? 0.2 : 0,
      score: 0,
      matchedQuery: question || queries[0] || "",
      matchedBy: "keyword",
      forced: true,
    });
    perDoc.set(doc.id, 1);
    if (!mentions) {
      silent.push({
        documentTitle: doc.title,
        dated: formatDocDate(doc.docDate, doc.datePrecision),
        reason: "This file was opened because the question named it. It does not contain the asked terms.",
      });
    }
  }
  return silent;
}

/**
 * Hybrid search over the org's knowledge base. Each query runs a pgvector cosine
 * search and a keyword search (BM25 where available), and the two rankings are fused
 * by position. Queries take turns adding their next best passage, skipping documents
 * that already have enough, until the limit is reached. By default only the newest
 * document in each series is searched.
 */
export interface RetrieveResult {
  chunks: RetrievedChunk[];
  silent: Array<{ documentTitle: string; dated: string; reason: string }>;
}

export async function retrieveDetailed(
  orgId: string,
  input: string | RetrieveOptions,
  k?: number
): Promise<RetrieveResult> {
  const opts: RetrieveOptions = typeof input === "string" ? { queries: [input], k } : input;
  const queries = opts.queries.map((q) => q.trim()).filter(Boolean).slice(0, 6);
  if (!queries.length) return { chunks: [], silent: [] };

  const { ids, scope, byId, isLatest } = await eligibleDocuments(orgId, opts);
  if (!ids.length) return { chunks: [], silent: [] };

  const embeddings = await embedTexts(queries);
  const perQuery = await Promise.all(queries.map((q, i) => searchOne(orgId, scope, q, embeddings[i])));

  const picked = new Map<string, Candidate>();
  const perDoc = new Map<string, number>();
  const limit = opts.k ?? DEFAULT_K;
  const depth = Math.max(0, ...perQuery.map((r) => r.length));
  for (let i = 0; i < depth && picked.size < limit; i++) {
    for (const results of perQuery) {
      const c = results[i];
      if (!c || picked.has(c.chunkId)) continue;
      const n = perDoc.get(c.documentId) ?? 0;
      if (n >= PER_DOCUMENT) continue;
      picked.set(c.chunkId, c);
      perDoc.set(c.documentId, n + 1);
      if (picked.size >= limit) break;
    }
  }

  const silent = await coverNamed(
    orgId,
    ids,
    byId,
    picked,
    perDoc,
    opts.question ?? "",
    queries
  );

  const chunks = Array.from(picked.values()).map((c) => {
    const doc = byId.get(c.documentId)!;
    return {
      chunkId: c.chunkId,
      documentId: c.documentId,
      documentTitle: doc.title,
      source: doc.source,
      docKind: doc.docKind,
      docDate: formatDocDate(doc.docDate, doc.datePrecision),
      series: doc.series,
      latestInSeries: isLatest(doc),
      content: c.content,
      similarity: c.similarity,
      matchedQuery: c.matchedQuery,
      matchedBy: c.matchedBy,
      forced: Boolean(c.forced),
    };
  });
  return { chunks, silent };
}

export async function retrieveContext(
  orgId: string,
  input: string | RetrieveOptions,
  k?: number
): Promise<RetrievedChunk[]> {
  return (await retrieveDetailed(orgId, input, k)).chunks;
}
