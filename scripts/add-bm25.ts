/** Adds the Neon-only BM25 keyword index. Safe to run again. Run with: npm run db:bm25 */
import fs from "fs";
import path from "path";
import postgres from "postgres";

async function main() {
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
  await sql.unsafe(fs.readFileSync(path.join(__dirname, "../drizzle/neon-bm25.sql"), "utf8"));
  console.log("BM25 index ready");
  await sql.end();
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
