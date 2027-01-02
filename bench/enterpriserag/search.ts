/**
 * Measures search alone: does retrieval return the documents each question needs?
 *
 *   npm run bench:search -- --name v2.0            tuning questions
 *   npm run bench:search -- --name v2.0 --explain  why that saved run missed each document
 *   npm run bench:search -- --name v2.0 --fresh    questions no version was tuned on
 *
 * The question itself is the only query, so runs are comparable. In the app a model
 * also writes one to four queries. Costs about 1.5 cents per question since 4.2.
 * The held-out test questions need --final; they are for the last measurement only.
 */
import fs from "fs";
import path from "path";
import postgres from "postgres";
import { embedTexts } from "../../src/lib/ai/embeddings";
import { searchKinds } from "../../src/lib/ai/lookup";
import { SEARCH_MODEL } from "../../src/lib/ai/provider";
import { SEARCH_VERSION, retrieveDetailed } from "../../src/lib/ai/retrieval";
import { benchmarkViewer } from "./access";
import { assertBudget, cost, record } from "./spend";

interface Question {
  question_id: string;
  question_type: string;
  question: string;
  expected_doc_ids: string[];
}

interface Outcome {
  id: string;
  type: string;
  required: string[];
  returned: string[];
  passages?: string[];
  missed: string[];
  ms: number;
  skipped?: string[];
  why?: Record<string, string>;
}

/** Matches CANDIDATES in retrieval.ts, for explaining misses. */
const CANDIDATES = 75;
const CONCURRENCY = 4;
const DATA = path.join(__dirname, "data");

const args = process.argv.slice(2);
const name = args[args.indexOf("--name") + 1];
if (!args.includes("--name") || !name || !/^[\w.-]+$/.test(name)) throw new Error("Pass --name <run name>");
const explain = args.includes("--explain");
const split = args.includes("--final") ? "test" : args.includes("--fresh") ? "fresh" : "dev";

async function inParallel<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]);
      }
    })
  );
  return out;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

function summarize(rows: Outcome[]) {
  const found = (r: Outcome) => r.required.length - r.missed.length;
  return {
    questions: rows.length,
    "found all": pct(mean(rows.map((r) => (r.missed.length ? 0 : 1)))),
    "found any": pct(mean(rows.map((r) => (found(r) ? 1 : 0)))),
    "average recall": pct(mean(rows.map((r) => found(r) / r.required.length))),
    "documents returned": mean(rows.map((r) => r.returned.length)).toFixed(1),
  };
}

async function main() {
  const out = path.join(DATA, `search.${split}.${name}.json`);
  if (explain && !fs.existsSync(out)) throw new Error(`Run ${name} without --explain first`);
  if (!explain && fs.existsSync(out)) throw new Error(`${out} exists; choose another --name`);

  const sql = postgres(process.env.DATABASE_URL!, { max: CONCURRENCY, prepare: false });
  const [org] = await sql<{ id: string }[]>`select id from organizations where slug = 'redwood-inference'`;
  const viewer = await benchmarkViewer(org.id);
  const docs = await sql<{ id: string; bench: string; kind: string }[]>`
    select id, metadata->>'benchId' bench, doc_kind kind from documents where org_id = ${org.id}`;
  const benchId = new Map(docs.map((d) => [d.id, d.bench]));
  const byBench = new Map(docs.map((d) => [d.bench, d]));

  const questions = fs
    .readFileSync(path.join(DATA, `questions.${split}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Question)
    .filter((q) => q.expected_doc_ids.length);
  const absent = questions.flatMap((q) => q.expected_doc_ids).filter((d) => !byBench.has(d));
  if (absent.length) throw new Error(`${absent.length} required documents are not loaded`);

  const tokens = Math.ceil(questions.reduce((n, q) => n + q.question.length, 0) / 3);
  assertBudget(cost("text-embedding-3-small", tokens) + (explain ? 0 : cost(SEARCH_MODEL, questions.length * 20_000, questions.length * 500)));

  const search = async (q: Question): Promise<Outcome> => {
    const started = Date.now();
    const { chunks, skipped, tokens: used } = await retrieveDetailed(viewer, { queries: [q.question], question: q.question });
    const ms = Date.now() - started;
    record(`search:${split}:${name}`, SEARCH_MODEL, used.input, used.output);
    const returned = Array.from(new Set(chunks.map((c) => benchId.get(c.documentId)!)));
    const required = Array.from(new Set(q.expected_doc_ids));
    return {
      id: q.question_id,
      type: q.question_type,
      required,
      returned,
      passages: chunks.map((c) => c.chunkId),
      missed: required.filter((d) => !returned.includes(d)),
      ms,
      ...(skipped.length ? { skipped } : {}),
    };
  };
  let rows: Outcome[];
  if (explain) {
    rows = (JSON.parse(fs.readFileSync(out, "utf8")) as { rows: Outcome[] }).rows;
    if (rows.some((r, i) => r.id !== questions[i]?.question_id)) throw new Error("Saved run used different questions");
  } else {
    await search(questions[0]); // Fills the word-count cache and wakes the database.
    rows = await inParallel(questions, search);
  }

  if (explain) {
    const vectors = await embedTexts(questions.map((q) => q.question));
    await inParallel(rows.map((r, i) => [r, i] as const), async ([r, i]) => {
      if (!r.missed.length) return;
      const kinds = searchKinds(questions[i].question) as string[];
      const missed = r.missed.map((d) => byBench.get(d)!);
      // Exact position of each document's closest chunk among every chunk, ignoring the index.
      const ranks = await sql<{ id: string; rank: number }[]>`
        with d as materialized (
          select document_id, embedding <=> ${JSON.stringify(vectors[i])}::vector as dist
          from chunks where org_id = ${org.id}
        ), best as (
          select document_id, min(dist) dist from d where document_id in ${sql(missed.map((m) => m.id))} group by 1
        )
        select b.document_id id, (select count(*)::int from d where d.dist < b.dist) + 1 as rank
        from best b`;
      const rankOf = new Map(ranks.map((x) => [x.id, x]));
      r.why = {};
      for (const m of missed) {
        const { rank } = rankOf.get(m.id)!;
        r.why[m.bench] = !kinds.includes(m.kind)
          ? "document type never searched"
          : rank > 100
            ? "ranked below 100 by meaning"
            : rank > CANDIDATES
              ? "ranked 76-100 by meaning"
              : "in top 75 by meaning, lost to ranking or result limit";
      }
    });
  }
  record(`search:${split}:${name}`, "text-embedding-3-small", tokens);

  const types = Array.from(new Set(rows.map((r) => r.type))).sort();
  console.table({
    ALL: summarize(rows),
    ...Object.fromEntries(types.map((t) => [t, summarize(rows.filter((r) => r.type === t))])),
  });
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  const at = (p: number) => times[Math.min(times.length - 1, Math.floor(times.length * p))];
  console.log(`time per search (${CONCURRENCY} at once): median ${at(0.5)} ms, 95th percentile ${at(0.95)} ms`);
  const weakened = rows.filter((r) => r.skipped?.length);
  if (weakened.length) console.warn(`${weakened.length} searches ran without a model step:`, weakened.map((r) => `${r.id} ${r.skipped}`));
  if (explain) {
    const why: Record<string, number> = {};
    const byType: Record<string, Record<string, number>> = {};
    for (const r of rows)
      for (const w of Object.values(r.why ?? {})) {
        why[w] = (why[w] ?? 0) + 1;
        (byType[r.type] ??= {})[w] = (byType[r.type][w] ?? 0) + 1;
      }
    console.log("missed documents by cause:", why, byType);
  }
  fs.writeFileSync(out, JSON.stringify({ name, version: SEARCH_VERSION, split, at: new Date().toISOString(), documents: docs.length, rows }, null, 1));
  console.log(`saved ${path.relative(process.cwd(), out)}`);
  await sql.end();
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  }
);
