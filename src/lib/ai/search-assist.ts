import { generateObject } from "ai";
import { z } from "zod";
import { hasOpenAI, searchModel } from "./provider";

/**
 * The two model calls inside search. Both are optional: if one fails or is too slow,
 * search carries on without it.
 */
const TIMEOUT_MS = 10_000;

const providerOptions = { openai: { reasoningEffort: "low" } };

export interface Assisted<T> {
  value: T | null;
  tokens: { input: number; output: number };
}

/** `about` is the organization's own one-line description. */
export const guessPrompt = (about?: string | null) => `You help search the internal knowledge base of a company${about ? ` described as "${about}"` : ""}. It holds chat threads, emails, documents, meeting transcripts, support and engineering tickets, sales records, and pull requests.

The person asking often avoids the proper terms and describes things in roundabout words. Imagine the document that answers them, as the specialist who wrote it would have written it.

Return:
- title: the title that document would probably have.
- excerpt: two to four sentences from it, on the point being asked about. Replace every roundabout description with the standard technical name, abbreviation, error code, or product term a specialist would use, even where the question did not. Keep the names, dates, numbers, and places given. Where the answer itself is unknown, leave it out instead of guessing.`;

export const RERANK_PROMPT = `You choose which passages to give a colleague who must answer a question using only what you hand them.

Return the numbers of the most useful passages, best first, up to 15.
- A passage is useful if it states part of the answer, or clearly belongs to the document that does. Check the names, dates, systems, and numbers: many passages cover the same topic for a different customer, incident, or product, and those are not useful.
- If the question needs several documents, include every one it needs, and both sides when documents disagree.
- Do not return passages that only share the topic when better ones exist.`;

const MONTHS =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DAY = new RegExp(`\\b(?:${MONTHS})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, "gi");
const NUMBER = /(?<![A-Za-z0-9_-])[$€£~<>≤≥+±]*\d[\d,.:]*(?:%|x|ms|s|m|h|k|gb|mb|tb)?(?![A-Za-z0-9_])/gi;

/**
 * Drops every date and number the question did not contain. The model is told not to invent
 * them, but did so in 53 of 180 benchmark guesses, so the rule is enforced here. Numbers
 * inside names, such as "H100" or "INC-9821", are left alone.
 */
export function withoutInventedNumbers(guess: string, question: string): string {
  const known = question.toLowerCase();
  return guess
    .replace(DAY, (m) => (known.includes(m.toLowerCase()) ? m : ""))
    .replace(NUMBER, (m) => {
      const digits = m.replace(/[^\d.,:]/g, "").replace(/[.,:]+$/, "");
      const pattern = new RegExp(`(?<!\\d)${digits.replace(/\./g, "\\.")}(?!\\d)`);
      return pattern.test(known) ? m : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function failed(step: string, err: unknown) {
  console.warn(`search: ${step} skipped:`, err instanceof Error ? err.message : err);
}

/**
 * Text resembling the document that would answer the question (HyDE), for searching only.
 * It can contain invented facts, so it must never be shown to a user or an answering model.
 */
export async function guessDocument(question: string, about?: string | null): Promise<Assisted<string>> {
  const none = { value: null, tokens: { input: 0, output: 0 } };
  if (!hasOpenAI() || !question.trim()) return none;
  try {
    const { object, usage } = await generateObject({
      model: searchModel(),
      providerOptions,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
      system: guessPrompt(about),
      prompt: question,
      schema: z.object({ title: z.string(), excerpt: z.string() }),
    });
    const text = withoutInventedNumbers(`${object.title}\n${object.excerpt}`, question);
    return { value: text || null, tokens: { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 } };
  } catch (err) {
    failed("document guess", err);
    return none;
  }
}

/** Positions of the most useful passages, best first. Null when reranking was not possible. */
export async function rerankPassages(question: string, passages: string[]): Promise<Assisted<number[]>> {
  const none = { value: null, tokens: { input: 0, output: 0 } };
  if (!hasOpenAI() || !question.trim() || passages.length < 2) return none;
  try {
    const { object, usage } = await generateObject({
      model: searchModel(),
      providerOptions,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
      system: RERANK_PROMPT,
      prompt: `Question: ${question}\n\n${passages.map((text, i) => `<passage number="${i + 1}">\n${text}\n</passage>`).join("\n")}`,
      schema: z.object({ passages: z.array(z.number().int()) }),
    });
    const value = Array.from(new Set(object.passages))
      .filter((n) => n >= 1 && n <= passages.length)
      .map((n) => n - 1);
    return { value, tokens: { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 } };
  } catch (err) {
    failed("reranking", err);
    return none;
  }
}
