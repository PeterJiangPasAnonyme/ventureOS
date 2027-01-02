/**
 * Measures written answers: runs the app's agent on each question, then grades the answer.
 *
 *   npm run bench:answers -- --name v4.2              about 30 questions
 *   npm run bench:answers -- --name v4.2 --limit 3    the first few, as a cheap try
 *
 * Running the same name again continues where it stopped. Grading follows the benchmark's
 * metrics-based evaluation without its document correction: one judge decides whether the
 * answer is correct, others check each expected fact separately, and a question scores the
 * share of facts present if the answer is correct, otherwise zero.
 */
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import postgres from "postgres";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import { eq } from "drizzle-orm";
import { getDb } from "../../src/lib/db";
import { organizations } from "../../src/lib/db/schema";
import { runAgent } from "../../src/lib/ai/orchestrator";
import { CHAT_MODEL } from "../../src/lib/ai/provider";
import { SEARCH_VERSION } from "../../src/lib/ai/retrieval";
import { HAS_FACT, IS_CORRECT, STRIP_CITATIONS } from "./grading-prompts";
import { benchmarkViewer } from "./access";
import { assertBudget, record, spent } from "./spend";

const JUDGE = "gpt-5.4";
const CONCURRENCY = 5;
/** Common types are trimmed and rare ones raised, so each kind of failure can show up. */
const SAMPLE: Record<string, number> = {
  basic: 6, semantic: 5, project_related: 4, conflicting_info: 3, completeness: 3, info_not_found: 3,
  intra_document_reasoning: 2, constrained: 2, miscellaneous: 1, high_level: 1,
};
const DATA = path.join(__dirname, "data");

const args = process.argv.slice(2);
const name = args[args.indexOf("--name") + 1];
if (!args.includes("--name") || !name || !/^[\w.-]+$/.test(name)) throw new Error("Pass --name <run name>");
const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : Infinity;

interface Question {
  question_id: string;
  question_type: string;
  question: string;
  expected_doc_ids: string[];
  gold_answer: string;
  answer_facts: string[];
}
interface Source {
  documentTitle: string;
  excerpt: string;
}
interface Row {
  id: string;
  type: string;
  question: string;
  gold: string;
  answer: string;
  ms: number;
  tools: string[];
  sources: Source[];
  required: string[];
  missed: string[];
  correct: boolean;
  reason: string;
  facts: { fact: string; present: boolean }[];
  score: number;
}

/** Logs the cost of every OpenAI call, including those the app makes internally. */
const pending = new Set<Promise<void>>();
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://api.openai.com/") || !res.ok || typeof init?.body !== "string") return res;
  const { model } = JSON.parse(init.body) as { model: string };
  const logged = res
    .clone()
    .text()
    .then((text) => {
      const count = (...keys: string[]) => {
        const found = Array.from(text.matchAll(new RegExp(`"(?:${keys.join("|")})"\\s*:\\s*(\\d+)`, "g")));
        return found.length ? Number(found[found.length - 1][1]) : 0;
      };
      record(`answers:${name}`, model, count("input_tokens", "prompt_tokens"), count("output_tokens", "completion_tokens"));
    })
    .finally(() => pending.delete(logged));
  pending.add(logged);
  return res;
};

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

async function ask(model: string, effort: string, prompt: string) {
  const { text } = await generateText({
    model: openai(model),
    providerOptions: { openai: { reasoningEffort: effort } },
    maxRetries: 6,
    prompt,
  });
  return text.trim();
}

async function grade(q: Question, answer: string) {
  const stripped = await ask("gpt-5.4-mini", "low", fill(STRIP_CITATIONS, { answer_string: answer }));
  const [verdict, ...facts] = await Promise.all([
    ask(JUDGE, "medium", fill(IS_CORRECT, { query: q.question, gold_answer: q.gold_answer, candidate_answer: stripped })),
    ...q.answer_facts.map((statement) => ask(JUDGE, "medium", fill(HAS_FACT, { answer: stripped, statement }))),
  ]);
  const { aligned, reason } = JSON.parse(verdict.slice(verdict.indexOf("{"), verdict.lastIndexOf("}") + 1)) as Record<string, string>;
  const checked = facts.map((text, i) => ({ fact: q.answer_facts[i], present: /\byes\b/i.test(text) }));
  const correct = /\byes\b/i.test(aligned);
  const share = checked.length ? checked.filter((f) => f.present).length / checked.length : 1;
  return { correct, reason, facts: checked, score: correct ? share : 0 };
}

/** A fixed draw: the same questions every time, so runs can be compared one by one. */
function sample(): Question[] {
  const all = ["dev", "fresh"].flatMap((split) =>
    fs.readFileSync(path.join(DATA, `questions.${split}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Question)
  );
  const order = (q: Question) => createHash("sha256").update(`answers-1:${q.question_id}`).digest("hex");
  const sorted = all.sort((a, b) => order(a).localeCompare(order(b)));
  return Object.entries(SAMPLE).flatMap(([type, n]) => sorted.filter((q) => q.question_type === type).slice(0, n));
}

async function main() {
  const file = path.join(DATA, `answers.${name}.json`);
  const saved: Record<string, Row> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).rows : {};
  const questions = sample();
  const todo = questions.filter((q) => !saved[q.question_id]).slice(0, limit);
  assertBudget(todo.length * 0.1);
  const [org] = await getDb().select().from(organizations).where(eq(organizations.slug, "redwood-inference"));
  const viewer = await benchmarkViewer(org.id);
  const sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
  const before = spent();

  let next = 0;
  const failures: string[] = [];
  const work = async () => {
    while (next < todo.length) {
      const q = todo[next++];
      try {
        const started = Date.now();
        let answer = "";
        const sources: Source[] = [];
        const tools: string[] = [];
        for await (const event of runAgent({ org, viewer, copilotType: "general", input: q.question, triggeredBy: "benchmark" })) {
          if (event.type === "error") throw new Error(event.message);
          if (event.type === "final") answer = event.brief;
          if (event.type !== "step" || event.step.type !== "observation") continue;
          const { tool, result } = event.step.payload as { tool: string; result: { sources?: Source[] } };
          tools.push(tool);
          if (tool === "retrieve_context") sources.push(...(result.sources ?? []));
        }
        const ms = Date.now() - started;
        // The agent reports titles, and titles repeat, so match on the passage text as well.
        const titles = Array.from(new Set(sources.map((s) => s.documentTitle)));
        const rows = titles.length
          ? await sql<{ bench: string; title: string; content: string }[]>`
              select d.metadata->>'benchId' bench, d.title, c.content from documents d join chunks c on c.document_id = d.id
              where d.org_id = ${org.id} and d.title in ${sql(titles)}`
          : [];
        const used = new Set(rows.filter((r) => sources.some((s) => s.documentTitle === r.title && r.content.startsWith(s.excerpt))).map((r) => r.bench));
        const required = Array.from(new Set(q.expected_doc_ids));
        saved[q.question_id] = {
          id: q.question_id, type: q.question_type, question: q.question, gold: q.gold_answer, answer, ms, tools, sources,
          required, missed: required.filter((d) => !used.has(d)), ...(await grade(q, answer)),
        };
        fs.writeFileSync(file, JSON.stringify({ name, search: SEARCH_VERSION, model: CHAT_MODEL, judge: JUDGE, at: new Date().toISOString(), rows: saved }, null, 1));
      } catch (err) {
        failures.push(`${q.question_id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  await Promise.all(pending);

  const rows = questions.map((q) => saved[q.question_id]).filter(Boolean);
  const pct = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(0)}%` : "-");
  const summarize = (rs: Row[]) => {
    const facts = rs.flatMap((r) => r.facts);
    return {
      questions: rs.length,
      correct: rs.filter((r) => r.correct).length,
      "facts present": pct(facts.filter((f) => f.present).length, facts.length),
      score: pct(rs.reduce((n, r) => n + r.score, 0), rs.length),
      "all documents found": `${rs.filter((r) => r.required.length && !r.missed.length).length}/${rs.filter((r) => r.required.length).length}`,
    };
  };
  console.table({ ALL: summarize(rows), ...Object.fromEntries(Object.keys(SAMPLE).map((t) => [t, summarize(rows.filter((r) => r.type === t))])) });
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`time per answer: median ${times[Math.floor(times.length / 2)]} ms, slowest ${times.at(-1)} ms`);
  console.log(`answer model ${CHAT_MODEL}, search ${SEARCH_VERSION}; about $${(spent() - before).toFixed(3)} spent`);
  if (failures.length) console.error(`${failures.length} questions failed:\n${failures.join("\n")}`);
  await sql.end();
  if (failures.length) process.exitCode = 1;
}

main().then(
  () => process.exit(),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  }
);
