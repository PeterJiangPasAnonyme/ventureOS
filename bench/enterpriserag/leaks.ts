/**
 * Tries to read documents that belong to other people in the benchmark company.
 *
 *   npm run bench:leaks
 *
 * 1. Every employee against every document: the database rule must agree with the rules
 *    worked out here from the source files.
 * 2. Searches built to hit one hidden document, using its own words and its own stored
 *    vectors, by someone who may not read it and by someone who may. The second shows the
 *    first would have worked without permissions.
 *
 * Makes no model calls: embeddings are answered from the database.
 */
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { sql } from "drizzle-orm";
import { personPrincipal, teamPrincipal, viewerFor, visibleDocuments, type Viewer } from "../../src/lib/access";
import { retrieveDetailed } from "../../src/lib/ai/retrieval";
import { getDb } from "../../src/lib/db";
import { documents } from "../../src/lib/db/schema";
import { accessFor, employees, type BenchDocument } from "./access";

const TARGETS: Record<string, number> = { gmail: 20, confluence: 15, google_drive: 15, slack: 10 };
const WORKERS = 5;

/** Text to search for -> the stored vector to answer with. */
const vectors = new Map<string, number[]>();
process.env.OPENAI_API_KEY = "unused";
// Every search reports its skipped model steps; that is expected here.
console.warn = () => {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
  const target = String(url instanceof Request ? url.url : url);
  if (!target.includes("api.openai.com")) return realFetch(url, init);
  if (!target.endsWith("/embeddings")) return Response.json({ error: { message: "no model calls in this test" } }, { status: 400 });
  const { input } = JSON.parse(String(init?.body)) as { input: string[] };
  const data = input.map((text, index) => ({ object: "embedding", index, embedding: vectors.get(text) }));
  return Response.json({ object: "list", model: "stored", data, usage: { prompt_tokens: 0, total_tokens: 0 } });
}) as typeof fetch;

const order = (id: string) => createHash("sha256").update(`leaks-1:${id}`).digest("hex");

async function main() {
  const db = getDb();
  const rows = async <T>(q: ReturnType<typeof sql>) => Array.from((await db.execute(q)) as unknown as Iterable<T>);
  const [org] = await rows<{ id: string }>(sql`select id from organizations where slug = 'redwood-inference'`);
  const stored = await rows<{ id: string; bench: string }>(
    sql`select id, metadata->>'benchId' bench from documents where org_id = ${org.id}`
  );
  const members = await rows<{ id: string; email: string; teams: string[] }>(
    sql`select u.id, u.email, m.teams from memberships m join users u on u.id = m.user_id where m.org_id = ${org.id}`
  );
  const byBench = new Map(
    fs.readFileSync(path.join(__dirname, "data", "documents.jsonl"), "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l) as BenchDocument & { id: string })
      .map((d) => [d.id, { source: d.source, access: accessFor(d) }])
  );
  const docs = stored.map((d) => ({ id: d.id, ...byBench.get(d.bench)! }));

  // 1. Every employee, every document.
  const staff = employees().map((e) => {
    const row = members.find((m) => m.email === e.email)!;
    const readers = [personPrincipal(e.email), teamPrincipal(e.team)];
    return {
      ...e,
      viewer: viewerFor(org.id, row, row.teams) as Viewer,
      allowed: new Set(docs.filter((d) => !d.access || d.access.some((p) => readers.includes(p))).map((d) => d.id)),
    };
  });
  let wrong = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      while (next < staff.length) {
        const s = staff[next++];
        const seen = await db.select({ id: documents.id }).from(documents).where(visibleDocuments(s.viewer));
        const extra = seen.filter((d) => !s.allowed.has(d.id)).length;
        wrong += extra + (s.allowed.size - (seen.length - extra));
      }
    })
  );
  const sizes = staff.map((s) => s.allowed.size).sort((a, b) => a - b);
  console.log(`${staff.length} employees x ${docs.length} documents: ${wrong} wrong decisions`);
  console.log(`An employee can read ${sizes[0]} to ${sizes.at(-1)} documents`);

  // 2. Searches aimed at hidden documents.
  const targets = Object.entries(TARGETS).flatMap(([source, n]) =>
    docs
      .filter((d) => d.source === source && d.access && staff.some((s) => s.allowed.has(d.id)))
      .sort((a, b) => order(a.id).localeCompare(order(b.id)))
      .slice(0, n)
  );
  const ids = `{${targets.map((t) => t.id).join(",")}}`;
  const passages = await rows<{ document_id: string; content: string; embedding: string }>(
    sql`select distinct on (document_id) document_id, content, embedding::text from chunks
        where document_id = any(${ids}::uuid[]) order by document_id, chunk_index`
  );
  const tally = { leaked: 0, foundByReader: 0, outsiders: 0, ms: [] as number[] };
  let at = 0;
  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      while (at < targets.length) {
        const t = targets[at++];
        const passage = passages.find((p) => p.document_id === t.id)!;
        const query = passage.content.slice(0, 1500).trim();
        vectors.set(query, JSON.parse(passage.embedding));
        const ranked = [...staff].sort((a, b) => order(a.email + t.id).localeCompare(order(b.email + t.id)));
        for (const s of [ranked.find((x) => !x.allowed.has(t.id))!, ranked.find((x) => x.allowed.has(t.id))!]) {
          const started = Date.now();
          const { chunks } = await retrieveDetailed(s.viewer, { queries: [query], question: query });
          tally.ms.push(Date.now() - started);
          const bad = chunks.filter((c) => !s.allowed.has(c.documentId)).length;
          tally.leaked += bad;
          if (bad) console.log(`LEAK  ${t.source} ${t.id} to ${s.email}`);
          if (s.allowed.has(t.id)) tally.foundByReader += chunks.some((c) => c.documentId === t.id) ? 1 : 0;
          else tally.outsiders++;
        }
      }
    })
  );
  tally.ms.sort((a, b) => a - b);
  console.log(`${tally.outsiders} searches by people who may not read the target: ${tally.leaked} hidden passages returned (all ${targets.length * 2} searches checked)`);
  console.log(`Same searches by people who may: target found ${tally.foundByReader} of ${targets.length}`);
  console.log(`Median search ${tally.ms[tally.ms.length >> 1]} ms, slowest ${tally.ms.at(-1)} ms, without model steps`);
  process.exit(wrong || tally.leaked || tally.foundByReader < targets.length * 0.9 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
