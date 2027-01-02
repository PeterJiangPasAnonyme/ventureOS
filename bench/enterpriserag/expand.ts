/**
 * Trials for rephrasing (3.0) and reranking (3.1, 4.0). Every model answer is saved, so
 * replay.py can compare versions without paying again. Add --fresh for the second question set.
 *
 *   npm run bench:expand -- rewrite            rephrase each question and search with the results
 *   npm run bench:expand -- document           guess the document that answers it, and search with that
 *   npm run bench:expand -- rerank single      rerank the original question's candidates
 *   npm run bench:expand -- rerank multi       rerank the candidates of all phrasings
 *   npm run bench:expand -- rerank document    rerank with the guessed document's candidates
 *   ... --limit 3                              try a few first
 */
import fs from "fs";
import path from "path";
import postgres from "postgres";
import { createOpenAI } from "@ai-sdk/openai";
import { generateObject } from "ai";
import { z } from "zod";
import { embedTexts } from "../../src/lib/ai/embeddings";
import { RERANK_PROMPT, guessPrompt } from "../../src/lib/ai/search-assist";
import { assertBudget, cost, record, spent } from "./spend";

const MODEL = "gpt-5.4-mini";
const DEPTH = 100;
/** Same text as the organization's one-liner in load.ts. */
const BENCH_ABOUT = "Runs AI models for other businesses";
/** Best passages the reranker reads, whatever document they come from. */
const RERANK_FROM = 50;
const DATA = path.join(__dirname, "data");
const args = process.argv.slice(2);
const split = args.includes("--fresh") ? "fresh" : "dev";
const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : Infinity;
/** Total passages to rerank; places beyond RERANK_FROM go to documents not yet included. */
const pool = args.includes("--pool") ? Number(args[args.indexOf("--pool") + 1]) : RERANK_FROM;
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1].split(",")) : undefined;
const model = createOpenAI({ apiKey: process.env.OPENAI_API_KEY })(MODEL);
const providerOptions = { openai: { reasoningEffort: "low" } };

interface Hit {
  chunk: string;
  doc: string;
  sim: number;
}
interface Lists {
  vector: Hit[];
  bm25: Hit[];
}
interface Question extends Lists {
  id: string;
  question: string;
}

const file = (name: string) => path.join(DATA, `${name}.${split}.json`);
const load = <T>(name: string): Record<string, T> =>
  fs.existsSync(file(name)) ? (JSON.parse(fs.readFileSync(file(name), "utf8")) as Record<string, T>) : {};

async function inParallel<T>(items: T[], width: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) await work(items[next++]);
    })
  );
}

const REWRITE = `You write searches for the internal knowledge base of a company that runs AI models for other businesses. It holds chat threads, emails, documents, meeting transcripts, support and engineering tickets, sales records, and pull requests.

The person asking may describe something in everyday or roundabout words. The document that answers them was written by a specialist or a colleague at the time, in the words they would naturally use.

Return:
- technical: the question rewritten with the exact terms, abbreviations, error codes, and product vocabulary such a document would most likely use. Keep every name, date, number, and place the person gave. Never invent one.
- keywords: 4 to 10 distinctive search words or short phrases, separated by spaces. No filler.
- parts: only if the question needs facts likely to sit in different documents, one short search per fact (2 or 3). Otherwise an empty list.`;

async function rewrite(questions: Question[], sql: postgres.Sql, orgId: string, style: "rewrites" | "document") {
  const saved = load<{ queries: string[]; lists: Lists[]; ms: number }>(style);
  const todo = questions.filter((q) => !saved[q.id]).slice(0, limit);
  assertBudget(cost(MODEL, todo.length * 500, todo.length * 400));
  const bench = new Map(
    (await sql<{ id: string; b: string }[]>`select id, metadata->>'benchId' b from documents where org_id = ${orgId}`).map((d) => [d.id, d.b])
  );
  await inParallel(todo, 6, async (q) => {
    const started = Date.now();
    const request = { model, providerOptions, maxRetries: 6, prompt: q.question };
    const answer =
      style === "document"
        ? await generateObject({ ...request, system: guessPrompt(BENCH_ABOUT), schema: z.object({ title: z.string(), excerpt: z.string() }) })
        : await generateObject({
            ...request,
            system: REWRITE,
            schema: z.object({ technical: z.string(), keywords: z.string(), parts: z.array(z.string()) }),
          });
    const { object, usage } = answer;
    const ms = Date.now() - started;
    record(`${style}:${split}`, MODEL, usage.inputTokens ?? 0, usage.outputTokens ?? 0);
    const queries = (
      "title" in object ? [`${object.title}\n${object.excerpt}`] : [object.technical, object.keywords, ...object.parts.slice(0, 3)]
    ).filter((s) => s.trim());
    const vectors = await embedTexts(queries);
    record(`${style}:${split}`, "text-embedding-3-small", Math.ceil(queries.join("").length / 3));
    const lists: Lists[] = [];
    for (let i = 0; i < queries.length; i++) {
      const v = JSON.stringify(vectors[i]);
      const hits = (rows: Iterable<{ id: string; d: string; dist: number }>) =>
        Array.from(rows).map((r) => ({ chunk: r.id, doc: bench.get(r.d)!, sim: 1 - r.dist }));
      const vector = await sql.begin(async (t) => {
        await t.unsafe("set local hnsw.ef_search = 200");
        return t<{ id: string; d: string; dist: number }[]>`select id, document_id d, (embedding <=> ${v}::vector)::float8 dist
          from chunks where org_id = ${orgId} order by embedding <=> ${v}::vector limit ${DEPTH}`;
      });
      const bm25 = await sql<{ id: string; d: string; dist: number }[]>`
        with best as materialized (
          select id, document_id d, embedding,
            to_tsvector('english', content) <@> to_bm25query(to_tsvector('english', ${queries[i]}), 'chunks_bm25_idx') score
          from chunks where org_id = ${orgId} order by score limit ${DEPTH})
        select id, d, (embedding <=> ${v}::vector)::float8 dist from best order by score`;
      lists.push({ vector: hits(vector), bm25: hits(bm25) });
    }
    saved[q.id] = { queries, lists, ms };
    fs.writeFileSync(file(style), JSON.stringify(saved));
  });
}

/** Reciprocal rank fusion over every list, as in retrieval.ts. */
function candidates(lists: Lists[]): string[] {
  const depth = Math.max(RERANK_FROM, pool);
  const points = new Map<string, number>();
  const doc = new Map<string, string>();
  for (const l of lists)
    for (const hits of [l.vector, l.bm25])
      hits.slice(0, depth).forEach((h, i) => {
        points.set(h.chunk, (points.get(h.chunk) ?? 0) + 1 / (60 + i));
        doc.set(h.chunk, h.doc);
      });
  const order = Array.from(points.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([chunk]) => chunk);
  const from = order.slice(0, RERANK_FROM);
  const seen = new Set(from.map((c) => doc.get(c)));
  for (const c of order) {
    if (from.length >= pool) break;
    if (seen.has(doc.get(c))) continue;
    seen.add(doc.get(c));
    from.push(c);
  }
  return from;
}

async function rerank(questions: Question[], sql: postgres.Sql, mode: "single" | "multi" | "document") {
  const name = `rerank-${mode}${pool > RERANK_FROM ? `-${pool}` : ""}`;
  const saved = load<{ from: string[]; picked: string[]; ms: number }>(name);
  const rewrites = mode === "single" ? {} : load<{ lists: Lists[] }>(mode === "multi" ? "rewrites" : "document");
  const todo = questions.filter((q) => !saved[q.id] && (!only || only.has(q.id))).slice(0, limit);
  assertBudget(cost(MODEL, todo.length * 220 * pool, todo.length * 600));
  await inParallel(todo, 6, async (q) => {
    if (mode !== "single" && !rewrites[q.id]) throw new Error(`Run rewrite first: ${q.id}`);
    const from = candidates([q, ...(rewrites[q.id]?.lists ?? [])]);
    const text = new Map(
      (await sql<{ id: string; content: string }[]>`select id, content from chunks where id in ${sql(from)}`).map((r) => [r.id, r.content])
    );
    const started = Date.now();
    const { object, usage } = await generateObject({
      model,
      providerOptions,
      maxRetries: 6,
      system: RERANK_PROMPT,
      prompt: `Question: ${q.question}\n\n${from.map((id, i) => `<passage number="${i + 1}">\n${text.get(id)}\n</passage>`).join("\n")}`,
      schema: z.object({ passages: z.array(z.number().int()) }),
    });
    record(`${name}:${split}`, MODEL, usage.inputTokens ?? 0, usage.outputTokens ?? 0);
    const picked = Array.from(new Set(object.passages)).filter((n) => n >= 1 && n <= from.length).map((n) => from[n - 1]);
    saved[q.id] = { from, picked, ms: Date.now() - started };
    fs.writeFileSync(file(name), JSON.stringify(saved));
  });
}

async function main() {
  const sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
  const [org] = await sql<{ id: string }[]>`select id from organizations where slug = 'redwood-inference'`;
  const { questions } = JSON.parse(fs.readFileSync(file("candidates"), "utf8")) as { questions: Question[] };
  if (args[0] === "rewrite") await rewrite(questions, sql, org.id, "rewrites");
  else if (args[0] === "document") await rewrite(questions, sql, org.id, "document");
  else if (args[0] === "rerank" && (args[1] === "single" || args[1] === "multi" || args[1] === "document")) await rerank(questions, sql, args[1]);
  else throw new Error("Use: rewrite | document | rerank single | rerank multi");
  console.log(`${args.join(" ")} done, $${spent().toFixed(3)} spent in total`);
  await sql.end();
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  }
);
