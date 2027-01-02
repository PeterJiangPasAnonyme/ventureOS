/**
 * Loads the benchmark subset into its own organization, chunked exactly as
 * VentureOS chunks an upload. Safe to stop and rerun: each batch is one
 * transaction, and documents already stored are skipped.
 *
 *   npm run bench:load -- [--limit N]
 *
 * Vectors travel in binary (base64 from OpenAI, COPY BINARY into Postgres),
 * about a fifth of the traffic of the usual JSON route.
 */
import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import postgres from "postgres";
import { splitDocument, type IngestInput } from "../../src/lib/ai/ingest";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../../src/lib/ai/provider";
import { accessFor } from "./access";
import { assertBudget, cost, record, spent } from "./spend";

export const BENCH_ORG = { slug: "redwood-inference", name: "Redwood Inference", oneLiner: "Runs AI models for other businesses" };
const DOCS_PER_BATCH = 40;
const WORKERS = 4;

type Raw = Record<string, unknown> & { title_field_name: string; content_field_names: string[] };
interface Line {
  id: string;
  source: string;
  path: string;
  doc: Raw;
}

const DATE_FIELD: Record<string, string> = {
  confluence: "last_updated",
  fireflies: "recorded_at",
  github: "updated_at",
  gmail: "last_email_at",
  google_drive: "last_modified",
  hubspot: "updated_at",
  jira: "updated_at",
  linear: "updated_at",
  slack: "last_message_ts",
};

/** Nearly half the Slack timestamps are placeholders such as 123456789; those become "no date". */
function docDate(line: Line): Date | undefined {
  const raw = line.doc[DATE_FIELD[line.source]];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const isEpoch = /^\d+(\.\d+)?$/.test(String(raw));
  const date = isEpoch ? new Date(Number(raw) * 1000) : new Date(String(raw));
  const year = date.getUTCFullYear();
  // Written-out dates are deliberate even when they fall in the company's future.
  return year >= 2019 && year <= (isEpoch ? 2028 : 2035) ? date : undefined;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join("\n\n");
  if (typeof value === "object") return JSON.stringify(value);
  // Part of the corpus holds the two characters "\n" where a line break belongs.
  return String(value).replace(/\\n/g, "\n").replace(/\u0000/g, "");
}

function toInput(line: Line): Omit<IngestInput, "orgId"> {
  const { doc } = line;
  const fields = doc.content_field_names;
  const content = fields
    .map((f) => ({ f, text: asText(doc[f]) }))
    .filter(({ text }) => text)
    .map(({ f, text }) => (fields.length > 1 ? `${f.replace(/_/g, " ")}:\n${text}` : text))
    .join("\n\n");
  const skip = new Set([...fields, "title_field_name", "content_field_names", "dataset_doc_uuid"]);
  const attributes = Object.fromEntries(Object.entries(doc).filter(([k]) => !skip.has(k)));
  return {
    title: asText(doc[doc.title_field_name]).slice(0, 300) || path.basename(line.path, ".json"),
    content,
    source: line.source === "gmail" ? "email" : line.source === "fireflies" ? "meeting" : "upload",
    docKind: "upload",
    docDate: docDate(line),
    metadata: { benchId: line.id, app: line.source, path: line.path, attributes },
  };
}

/** All workers share one queue, kept under the account's 1M tokens-per-minute limit. */
const TOKENS_PER_MINUTE = 750_000;
let nextSlot = 0;
async function pace(texts: string[]) {
  const tokens = texts.reduce((n, t) => n + t.length, 0) / 4;
  const wait = Math.max(0, nextSlot - Date.now());
  nextSlot = Date.now() + wait + (tokens / TOKENS_PER_MINUTE) * 60_000;
  if (wait) await new Promise((r) => setTimeout(r, wait));
}

async function embed(texts: string[]): Promise<{ vectors: Buffer[]; tokens: number }> {
  for (let attempt = 1; ; attempt++) {
    await pace(texts);
    const res = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts, encoding_format: "base64" }),
      signal: AbortSignal.timeout(120_000),
    }).catch((err: Error) => err);
    if (!(res instanceof Error) && res.ok) {
      const json = (await res.json()) as {
        data: Array<{ index: number; embedding: string }>;
        usage: { total_tokens: number };
      };
      const vectors = json.data
        .sort((a, b) => a.index - b.index)
        .map((d) => Buffer.from(d.embedding, "base64"));
      if (vectors.length !== texts.length || vectors.some((v) => v.length !== EMBEDDING_DIMENSIONS * 4)) {
        throw new Error("OpenAI returned an unexpected number or size of embeddings");
      }
      return { vectors, tokens: json.usage.total_tokens };
    }
    const detail = res instanceof Error ? res.message : `${res.status} ${(await res.text()).slice(0, 300)}`;
    const retry = res instanceof Error || res.status === 429 || res.status >= 500;
    if (!retry || /insufficient_quota|spend_limit/.test(detail) || attempt === 8) throw new Error(`Embedding failed: ${detail}`);
    await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** attempt)));
  }
}

/* Postgres binary COPY: each field is a length then its bytes, big-endian. */
const field = (body: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length);
  return Buffer.concat([length, body]);
};
const uuid = (id: string) => Buffer.from(id.replace(/-/g, ""), "hex");
const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
function pgVector(littleEndian: Buffer) {
  const header = Buffer.alloc(4);
  header.writeInt16BE(EMBEDDING_DIMENSIONS, 0);
  return Buffer.concat([header, Buffer.from(littleEndian).swap32()]);
}
const COPY_START = Buffer.concat([Buffer.from("PGCOPY\n\xff\r\n\0", "latin1"), Buffer.alloc(8)]);
const COPY_END = Buffer.from([0xff, 0xff]);

async function main() {
  const at = process.argv.indexOf("--limit");
  const limit = at > 0 ? Number(process.argv[at + 1]) : Infinity;
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
  const url = process.env.DATABASE_URL ?? "";
  if (!url.includes("neon.tech")) throw new Error("bench:load only writes to Neon; check .env.neon.local");
  const sql = postgres(url.replace("-pooler.", "."), { max: WORKERS, onnotice: () => {} });

  await sql`insert into organizations (name, slug, one_liner) values (${BENCH_ORG.name}, ${BENCH_ORG.slug}, ${BENCH_ORG.oneLiner})
    on conflict (slug) do update set one_liner = excluded.one_liner`;
  const [org] = await sql<{ id: string }[]>`select id from organizations where slug = ${BENCH_ORG.slug}`;
  const stored = new Set(
    (await sql<{ id: string }[]>`select metadata->>'benchId' as id from documents where org_id = ${org.id}`).map((r) => r.id)
  );
  const all = fs
    .readFileSync(path.join(__dirname, "data", "documents.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);
  const todo = all.filter((l) => !stored.has(l.id)).slice(0, limit);
  const batches: Line[][] = [];
  for (let i = 0; i < todo.length; i += DOCS_PER_BATCH) batches.push(todo.slice(i, i + DOCS_PER_BATCH));
  console.log(`${stored.size} already stored, loading ${todo.length}`);

  const started = Date.now();
  let docsDone = 0;
  let chunksDone = 0;
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      const batch = batches[next++].map((line) => {
        const input = toInput(line);
        return { id: randomUUID(), input, access: accessFor(line), pieces: splitDocument(input).pieces };
      });
      const pieces = batch.flatMap((d) => d.pieces.map((text, i) => ({ documentId: d.id, i, text })));
      assertBudget(cost(EMBEDDING_MODEL, pieces.reduce((n, p) => n + p.text.length, 0) / 3));

      const vectors: Buffer[] = [];
      for (let i = 0; i < pieces.length; i += 200) {
        const out = await embed(pieces.slice(i, i + 200).map((p) => p.text));
        record("load documents", EMBEDDING_MODEL, out.tokens);
        vectors.push(...out.vectors);
      }

      await sql.begin(async (tx) => {
        await tx`insert into documents ${tx(
          batch.map(({ id, input, access }) => ({
            id,
            org_id: org.id,
            title: input.title,
            content: input.content,
            source: input.source!,
            doc_kind: input.docKind!,
            doc_date: input.docDate ?? null,
            access,
            metadata: tx.json(input.metadata as postgres.JSONValue),
          }))
        )}`;
        const copy = await tx`copy chunks (org_id, document_id, chunk_index, content, embedding) from stdin with (format binary)`.writable();
        const rows = pieces.map((p, i) =>
          Buffer.concat([
            Buffer.from([0, 5]),
            field(uuid(org.id)),
            field(uuid(p.documentId)),
            field(int32(p.i)),
            field(Buffer.from(p.text, "utf8")),
            field(pgVector(vectors[i])),
          ])
        );
        await pipeline(Readable.from([COPY_START, ...rows, COPY_END]), copy);
      });
      docsDone += batch.length;
      chunksDone += pieces.length;
      const secs = (Date.now() - started) / 1000;
      console.log(`${docsDone}/${todo.length} docs, ${chunksDone} chunks, ${secs.toFixed(0)}s, $${spent().toFixed(4)} spent in total`);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  await sql.end();
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
