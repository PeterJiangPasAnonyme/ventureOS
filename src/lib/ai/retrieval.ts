import { getDb } from "@/lib/db";
import { chunks, documents, organizations } from "@/lib/db/schema";
import { and, asc, cosineDistance, desc, eq, inArray, not, notInArray, sql, type SQL } from "drizzle-orm";
import { embedTexts } from "./embeddings";
import { formatDocDate } from "@/lib/utils";
import { visibleDocuments, type Viewer } from "@/lib/access";
import type { DocKind } from "@/lib/db/schema";
import { searchKinds, titleHints } from "./lookup";
import { hasOpenAI } from "./provider";
import { guessDocument, rerankPassages } from "./search-assist";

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
  /** Not everyone in the company may read this document. */
  restricted: boolean;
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
export const SEARCH_VERSION = "4.2";

/** How many passages each search method contributes per query. */
const CANDIDATES = 75;
/**
 * What the reranker reads: the best merged passages, then the best passage of further
 * documents. Limiting passages per document here instead would hide parts of long documents.
 */
const RERANK_BEST = 50;
const RERANK_NEW_DOCUMENTS = 25;
/** Most passages from one document, among the reranker's picks and when there are none. */
const PER_DOCUMENT_PICKED = 5;
const PER_DOCUMENT = 3;
/**
 * Passages returned in total. There is no similarity cutoff: "close to the best hit"
 * punishes a question for having one strong match, which hid the second document of
 * multi-document questions. Measured in bench/enterpriserag.
 */
const DEFAULT_K = 20;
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
  restricted: boolean;
}

/**
 * Which documents are eligible, and which are the newest in their series. Documents the
 * viewer may not read come back only as ids to exclude; "newest" means newest they can see.
 */
async function eligibleDocuments(viewer: Viewer, opts: RetrieveOptions) {
  const db = getDb();
  const visible = visibleDocuments(viewer);
  const visibleDocs = db
    .select({
      id: documents.id,
      title: documents.title,
      source: documents.source,
      docKind: documents.docKind,
      docDate: documents.docDate,
      datePrecision: documents.datePrecision,
      series: documents.series,
      restricted: sql<boolean>`${documents.access} is not null`,
    })
    .from(documents)
    .where(visible);
  const hiddenDocs = db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.orgId, viewer.orgId), not(visible)));
  const [docs, hidden]: [DocInfo[], Array<{ id: string }>] = await Promise.all([visibleDocs, hiddenDocs]);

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
  const excluded = [...hidden, ...docs.filter((d) => !eligibleIds.has(d.id))].map((d) => d.id);
  return {
    ids,
    eligibleIds,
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

interface Ranking {
  /** What to report as the query behind these passages. */
  label: string;
  vectorRows: Row[];
  keywordRows: Row[];
}

async function searchOne(
  orgId: string,
  documentScope: SQL | undefined,
  query: string,
  embedding: number[],
  label = query
): Promise<Ranking> {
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
    await tx.execute(sql`set local hnsw.ef_search = 200`);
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
  return { label, vectorRows, keywordRows };
}

interface Row {
  chunkId: string;
  documentId: string;
  content: string;
  distance: number;
}

/**
 * Reciprocal rank fusion. The two methods score on different scales, so only positions
 * are combined; a passage found several times adds its points from each.
 */
function fuse(rankings: Ranking[]): Candidate[] {
  const merged = new Map<string, Candidate>();
  const add = (rows: Row[], matchedBy: "vector" | "keyword", label: string) =>
    rows.forEach((row, rank) => {
      const points = 1 / (RRF_K + rank);
      const prior = merged.get(row.chunkId);
      if (prior) {
        prior.score += points;
        if (prior.matchedBy !== matchedBy) prior.matchedBy = "both";
        return;
      }
      merged.set(row.chunkId, {
        chunkId: row.chunkId,
        documentId: row.documentId,
        content: row.content,
        similarity: 1 - Number(row.distance),
        score: points,
        matchedQuery: label,
        matchedBy,
      });
    });
  for (const { label, vectorRows, keywordRows } of rankings) {
    add(vectorRows, "vector", label);
    add(keywordRows, "keyword", label);
  }
  return Array.from(merged.values()).sort((a, b) => b.score - a.score);
}

/** Extends `chosen` to `limit`, giving places to documents not yet in it. */
function addNewDocuments(chosen: Candidate[], from: Candidate[], limit: number): Candidate[] {
  const out = [...chosen];
  const seen = new Set(out.map((c) => c.documentId));
  for (const c of from) {
    if (out.length >= limit) break;
    if (seen.has(c.documentId)) continue;
    seen.add(c.documentId);
    out.push(c);
  }
  return out;
}

/** The first `limit` passages, skipping documents that already have `perDocument`. */
function takeCapped(from: Candidate[], limit: number, perDocument: number): Candidate[] {
  const count = new Map<string, number>();
  const out: Candidate[] = [];
  for (const c of from) {
    if (out.length >= limit) break;
    const n = count.get(c.documentId) ?? 0;
    if (n >= perDocument) continue;
    count.set(c.documentId, n + 1);
    out.push(c);
  }
  return out;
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

export interface RetrieveResult {
  chunks: RetrievedChunk[];
  silent: Array<{ documentTitle: string; dated: string; reason: string }>;
  /** Model steps that failed or timed out, so results are weaker than usual. */
  skipped: Array<"guess" | "rerank">;
  /** Tokens used by the model steps. */
  tokens: { input: number; output: number };
}

/**
 * Hybrid search over the org's knowledge base.
 *
 * 1. A model guesses what the answering document looks like, to bridge everyday wording
 *    and the terms documents use.
 * 2. The question, the queries, and the guess each run a pgvector cosine search and a
 *    keyword search (BM25 where available). All rankings are fused by position.
 * 3. A model reads the best passages and picks the useful ones. Places left over go to
 *    documents it did not pick, since a question may need several.
 *
 * Without a model, or if a call fails, the fused order is used. By default only the
 * newest document in each series is searched, and only documents the viewer may read.
 */
export async function retrieveDetailed(
  viewer: Viewer,
  input: string | RetrieveOptions,
  k?: number
): Promise<RetrieveResult> {
  const { orgId } = viewer;
  const opts: RetrieveOptions = typeof input === "string" ? { queries: [input], k } : input;
  const queries = opts.queries.map((q) => q.trim()).filter(Boolean).slice(0, 6);
  const empty: RetrieveResult = { chunks: [], silent: [], skipped: [], tokens: { input: 0, output: 0 } };
  if (!queries.length) return empty;

  const question = opts.question?.trim() || queries[0];
  const searches = Array.from(new Set([question, ...queries]));
  // A follow-up such as "and in March?" only makes sense next to the queries written for it.
  const target = searches.length > 1 ? `${question}\nSearching for: ${queries.join("; ")}` : question;

  const searchQuestions = async (scope: SQL | undefined) => {
    const embeddings = await embedTexts(searches);
    return Promise.all(searches.map((q, i) => searchOne(orgId, scope, q, embeddings[i])));
  };
  const searchGuess = async (scope: SQL | undefined) => {
    const [org] = await getDb()
      .select({ oneLiner: organizations.oneLiner })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    const guess = await guessDocument(target, org?.oneLiner);
    if (!guess.value) return { guess, rankings: [] };
    const [embedding] = await embedTexts([guess.value]);
    // Labelled with the question: a guess can hold invented facts and must not leave search.
    return { guess, rankings: [await searchOne(orgId, scope, guess.value, embedding, question)] };
  };

  const { ids, eligibleIds, scope, byId, isLatest } = await eligibleDocuments(viewer, opts);
  if (!ids.length) return empty;
  const [asked, guessed] = await Promise.all([searchQuestions(scope), searchGuess(scope)]);

  // The queries already exclude these. Checking again means a document added or locked
  // since the list was read can never get through.
  const fused = fuse([...asked, ...guessed.rankings]).filter((c) => eligibleIds.has(c.documentId));
  const read = addNewDocuments(fused.slice(0, RERANK_BEST), fused, RERANK_BEST + RERANK_NEW_DOCUMENTS);
  const ranked = await rerankPassages(target, read.map((c) => c.content));
  const limit = opts.k ?? DEFAULT_K;
  let chosen: Candidate[];
  if (ranked.value?.length) {
    chosen = takeCapped(ranked.value.map((i) => read[i]), limit, PER_DOCUMENT_PICKED);
    chosen = addNewDocuments(chosen, read, limit);
    const used = new Set(chosen);
    chosen.push(...read.filter((c) => !used.has(c)).slice(0, limit - chosen.length));
  } else {
    chosen = takeCapped(fused, limit, PER_DOCUMENT);
  }
  const picked = new Map(chosen.map((c) => [c.chunkId, c]));
  const perDoc = new Map<string, number>();
  for (const c of chosen) perDoc.set(c.documentId, (perDoc.get(c.documentId) ?? 0) + 1);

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
      restricted: doc.restricted,
      content: c.content,
      similarity: c.similarity,
      matchedQuery: c.matchedQuery,
      matchedBy: c.matchedBy,
      forced: Boolean(c.forced),
    };
  });
  const skipped: RetrieveResult["skipped"] = [];
  if (hasOpenAI() && !guessed.guess.value) skipped.push("guess");
  if (hasOpenAI() && !ranked.value && read.length > 1) skipped.push("rerank");
  return {
    chunks,
    silent,
    skipped,
    tokens: {
      input: guessed.guess.tokens.input + ranked.tokens.input,
      output: guessed.guess.tokens.output + ranked.tokens.output,
    },
  };
}

export async function retrieveContext(
  viewer: Viewer,
  input: string | RetrieveOptions,
  k?: number
): Promise<RetrievedChunk[]> {
  return (await retrieveDetailed(viewer, input, k)).chunks;
}
