/** Checks what is stored in Neon against the source files. Run with: npm run bench:verify */
import fs from "fs";
import path from "path";
import postgres from "postgres";
import { embedTexts } from "../../src/lib/ai/embeddings";

async function main() {
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
  const [org] = await sql<{ id: string }[]>`select id from organizations where slug = 'redwood-inference'`;
  const [n] = await sql`
    select (select count(*)::int from documents where org_id = ${org.id}) documents,
           (select count(distinct metadata->>'benchId')::int from documents where org_id = ${org.id}) distinct_ids,
           (select count(*)::int from chunks where org_id = ${org.id}) chunks,
           (select count(*)::int from chunks where org_id = ${org.id} and embedding is null) without_embedding,
           (select count(*)::int from documents d where org_id = ${org.id} and not exists (select 1 from chunks c where c.document_id = d.id)) documents_without_chunks,
           (select count(*)::int from documents where org_id = ${org.id} and doc_date is null) undated,
           pg_size_pretty(pg_database_size(current_database())) size`;
  console.log(n);

  const sample = await sql<{ content: string; embedding: string }[]>`
    select content, embedding::text from chunks where org_id = ${org.id} order by md5(id::text) limit 5`;
  const fresh = await embedTexts(sample.map((s) => s.content));
  const similar = sample.map((s, i) => {
    const v = JSON.parse(s.embedding) as number[];
    const dot = v.reduce((sum, x, j) => sum + x * fresh[i][j], 0);
    return dot / (Math.hypot(...v) * Math.hypot(...fresh[i]));
  });
  console.log("stored vs re-embedded similarity:", similar.map((s) => s.toFixed(5)).join(" "));

  const ids = new Set((await sql<{ id: string }[]>`select metadata->>'benchId' id from documents where org_id = ${org.id}`).map((r) => r.id));
  for (const split of ["dev", "test"]) {
    const missing = fs
      .readFileSync(path.join(__dirname, "data", `questions.${split}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => (JSON.parse(l) as { expected_doc_ids: string[] }).expected_doc_ids)
      .filter((d) => !ids.has(d)).length;
    console.log(`${split}: ${missing} required documents not stored`);
  }
  await sql.end();
  if (similar.some((s) => s < 0.999)) throw new Error("Stored vectors do not match their text");
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  }
);
