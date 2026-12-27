/**
 * Saves the deep candidate lists behind each tuning question, so ranking rules can be
 * tried in seconds by replay.py without searching again. Run with: npm run bench:collect
 * Add -- --fresh for the questions no version was tuned on.
 */
import fs from "fs";
import path from "path";
import postgres from "postgres";
import { embedTexts } from "../../src/lib/ai/embeddings";
import { assertBudget, cost, record } from "./spend";

const DATA = path.join(__dirname, "data");
const SPLIT = process.argv.includes("--fresh") ? "fresh" : "dev";
const DEPTH = 100;
const CONCURRENCY = 4;

async function main() {
  const sql = postgres(process.env.DATABASE_URL!, { max: CONCURRENCY, prepare: false, onnotice: () => {} });
  const [org] = await sql<{ id: string }[]>`select id from organizations where slug = 'redwood-inference'`;
  const bench = new Map(
    (await sql<{ id: string; b: string }[]>`select id, metadata->>'benchId' b from documents where org_id = ${org.id}`).map((d) => [d.id, d.b])
  );
  const questions = fs
    .readFileSync(path.join(DATA, `questions.${SPLIT}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { question_id: string; question_type: string; question: string; expected_doc_ids: string[] })
    .filter((q) => q.expected_doc_ids.length);
  const tokens = Math.ceil(questions.reduce((n, q) => n + q.question.length, 0) / 3);
  assertBudget(cost("text-embedding-3-small", tokens));
  const vectors = await embedTexts(questions.map((q) => q.question));
  record("collect", "text-embedding-3-small", tokens);

  const [{ n: total }] = await sql<{ n: number }[]>`select count(*)::int n from chunks where org_id = ${org.id}`;
  const lexemes = await Promise.all(
    questions.map(async (q) =>
      (await sql<{ lexeme: string }[]>`select lexeme from unnest(to_tsvector('english', ${q.question}))`)
        .map((r) => r.lexeme)
        .filter((l) => /^[a-z0-9.]+$/.test(l) && l.length >= 2)
    )
  );
  const df = new Map(
    (
      await sql<{ word: string; ndoc: number }[]>`
        select word, ndoc from ts_stat(${`select to_tsvector('english', content) from chunks where org_id = '${org.id}'`})
        where word in ${sql(Array.from(new Set(lexemes.flat())))}`
    ).map((r) => [r.word, Number(r.ndoc)])
  );

  type Row = { id: string; d: string; dist: number; rare?: boolean };
  const shape = (rows: Iterable<Row>) =>
    Array.from(rows).map((r) => ({ chunk: r.id, doc: bench.get(r.d)!, sim: 1 - r.dist, ...(r.rare ? { rare: true } : {}) }));
  const out = new Array(questions.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < questions.length) {
        const i = next++;
        const v = JSON.stringify(vectors[i]);
        const nearest = (ef: number, limit: number) =>
          sql.begin(async (t) => {
            await t.unsafe(`set local hnsw.ef_search = ${ef}`);
            return t<Row[]>`select id, document_id d, (embedding <=> ${v}::vector)::float8 dist from chunks
              where org_id = ${org.id} order by embedding <=> ${v}::vector limit ${limit}`;
          });
        const useful = lexemes[i].filter((l) => (df.get(l) ?? 0) <= total * 0.25);
        const rare = useful.filter((l) => (df.get(l) ?? 0) > 0 && df.get(l)! <= 2);
        const keyword = useful.length
          ? await sql<Row[]>`select id, document_id d, (embedding <=> ${v}::vector)::float8 dist,
              to_tsvector('english', content) @@ to_tsquery('simple', ${rare.join(" | ")}) rare
              from (select *, ts_rank(to_tsvector('english', content), to_tsquery('simple', ${useful.join(" | ")})) r from chunks
                where org_id = ${org.id} and to_tsvector('english', content) @@ to_tsquery('simple', ${useful.join(" | ")})
                order by r desc limit ${DEPTH}) c order by r desc`
          : [];
        const q = questions[i];
        const bm25 = await sql<Row[]>`
          with best as materialized (
            select id, document_id d, embedding,
              to_tsvector('english', content) <@> to_bm25query(to_tsvector('english', ${q.question}), 'chunks_bm25_idx') score
            from chunks where org_id = ${org.id} order by score limit ${DEPTH})
          select id, d, (embedding <=> ${v}::vector)::float8 dist from best order by score`;
        out[i] = {
          id: q.question_id,
          type: q.question_type,
          question: q.question,
          required: Array.from(new Set(q.expected_doc_ids)),
          terms: Object.fromEntries(lexemes[i].map((l) => [l, df.get(l) ?? 0])),
          today: shape(await nearest(40, 24)),
          vector: shape(await nearest(400, DEPTH)),
          keyword: shape(keyword),
          bm25: shape(bm25),
        };
      }
    })
  );
  fs.writeFileSync(path.join(DATA, `candidates.${SPLIT}.json`), JSON.stringify({ chunks: total, questions: out }));
  console.log(`saved candidates for ${out.length} questions`);
  await sql.end();
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  }
);
