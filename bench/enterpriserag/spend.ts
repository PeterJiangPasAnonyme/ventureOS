import fs from "fs";
import path from "path";

/** USD per million tokens: https://developers.openai.com/api/docs/pricing (2027-01-02). */
const PRICE: Record<string, { input: number; output: number }> = {
  "text-embedding-3-small": { input: 0.02, output: 0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-5.4": { input: 2.5, output: 15 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5 },
};

export const BUDGET_USD = Number(process.env.BENCH_BUDGET_USD ?? 35);
const LEDGER = path.join(__dirname, "data", "spend.jsonl");

export function cost(model: string, input: number, output = 0): number {
  const price = PRICE[model];
  if (!price) throw new Error(`No price recorded for ${model}; add it to spend.ts first`);
  return (input * price.input + output * price.output) / 1e6;
}

export function spent(): number {
  if (!fs.existsSync(LEDGER)) return 0;
  return fs
    .readFileSync(LEDGER, "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => sum + (JSON.parse(line) as { usd: number }).usd, 0);
}

/** Call before paid work. Throws once the benchmark's own budget would be exceeded. */
export function assertBudget(nextUsd: number) {
  const total = spent() + nextUsd;
  if (total > BUDGET_USD) {
    throw new Error(`Benchmark budget reached: $${total.toFixed(2)} would exceed $${BUDGET_USD}`);
  }
}

export function record(what: string, model: string, input: number, output = 0) {
  const usd = cost(model, input, output);
  fs.appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), what, model, input, output, usd }) + "\n");
}
