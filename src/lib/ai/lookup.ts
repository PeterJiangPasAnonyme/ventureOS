import type { DocKind } from "@/lib/db/schema";

/** Structured store the run must hit after retrieve_context. */
export type RequiredLookup = "get_metric" | "list_tasks" | "query_dataset" | "get_decision";

export const WANTS_TASKS =
  /\b(in motion|still open|what'?s (left|due|slipping|blocked)|priorit(y|ies)|task board|what we owe|what is stuck)\b/i;
export const WANTS_DATASET =
  /\b(how many (users|rows|bookers)|user(s)? export|count (of )?users|dataset|row-level)\b/i;
export const IS_DECISION =
  /\b(did we (decide|agree)|was (it|that) decided|decision to|raise the take rate|take rate)\b/i;
export const WANTS_FIGURES =
  /\b(bookings|revenue|take rate|cash|subscriber|metric|traction|commission|walk in with|prep me|figures|how much|net revenue)\b/i;

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};

/**
 * Which structured store a question needs after search. Null means search
 * is enough: the answer is in notes, or the matching tool is not allowed.
 */
export function requiredLookup(
  input: string,
  allowed: readonly string[]
): RequiredLookup | null {
  if (WANTS_TASKS.test(input) && allowed.includes("list_tasks")) return "list_tasks";
  if (WANTS_DATASET.test(input) && allowed.includes("query_dataset")) return "query_dataset";
  if (IS_DECISION.test(input) && allowed.includes("get_decision")) return "get_decision";
  if (!IS_DECISION.test(input) && WANTS_FIGURES.test(input) && allowed.includes("get_metric")) {
    return "get_metric";
  }
  return null;
}

/** Companion call after list_tasks, when the copilot has objectives. */
export function followOnLookup(
  lookup: RequiredLookup | null,
  allowed: readonly string[]
): "list_objectives" | null {
  if (lookup === "list_tasks" && allowed.includes("list_objectives")) return "list_objectives";
  return null;
}

export function decisionTopic(input: string): string | undefined {
  if (/take rate|12\s?%|snow pass|rais(e|ing) the/.test(input)) return "take rate";
  if (/deposit|school|blackcomb|14.?day/.test(input)) return "deposit";
  if (/ikon/.test(input)) return "ikon";
  return undefined;
}

/**
 * Document kinds that should be searched for this question. Ledger and datasets stay out.
 * A plain upload has no declared kind, so it could answer anything and is always searched.
 */
export function searchKinds(text: string): DocKind[] {
  return [...declaredKinds(text), "upload"];
}

function declaredKinds(text: string): DocKind[] {
  const q = text.toLowerCase();
  if (/\bnotion\b/.test(q)) return ["scan"];
  if (
    /\b(weski|ski\.com|competitor scan|competitor)\b/.test(q) &&
    !/\b(prep|walk in|investor meeting)\b/.test(q)
  ) {
    return ["scan"];
  }
  if (IS_DECISION.test(q)) return ["note"];
  if (/\b(deposit|school|blackcomb|guest recovery|14.?day)\b/.test(q)) return ["note"];
  if (WANTS_TASKS.test(q)) return ["note", "roadmap"];
  if (WANTS_FIGURES.test(q) && !IS_DECISION.test(q)) return ["note", "deck", "call", "roadmap"];
  return ["note", "call", "deck", "scan", "roadmap"];
}

/** Calendar days named in the text, as YYYY-MM-DD (year defaults to 2026). */
export function namedDates(text: string): string[] {
  const found = new Set<string>();
  const iso = text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g);
  for (const m of Array.from(iso)) found.add(`${m[1]}-${m[2]}-${m[3]}`);
  const named = text.matchAll(
    /\b(?:(\d{1,2})\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:\s*,?\s*(20\d{2}))?\b/gi
  );
  for (const m of Array.from(named)) {
    const month = MONTHS[m[2].toLowerCase()];
    const day = Number(m[1] || m[3]);
    const year = Number(m[4] || "2026");
    if (month && day >= 1 && day <= 31) {
      found.add(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    }
  }
  return Array.from(found);
}

/** Title fragments the question is clearly pointing at. Dates alone do not count. */
export function titleHints(text: string): string[] {
  const q = text.toLowerCase();
  const hints: string[] = [];
  if (/\bsupply\b/.test(q)) hints.push("Supply review");
  if (/\bguest recovery\b/.test(q)) hints.push("Guest recovery");
  if (/\bstandup\b/.test(q)) hints.push("Rank standup");
  if (/\b(group sales|school block|blackcomb|deposit)\b/.test(q)) {
    hints.push("Group sales queue");
    hints.push("Guest recovery");
  }
  if (/\broadmap\b/.test(q)) hints.push("Roadmap, working copy");
  if (/\b(investor prep|prep note)\b/.test(q)) hints.push("Investor prep");
  return hints;
}

export function lookupInstruction(lookup: RequiredLookup | null): string {
  if (lookup === "get_metric") {
    return "After retrieve_context, you will be required to call get_metric with no metric and no period, and include_claims false. That returns the ledger snapshot (bookings, commission, take rate, net revenue, cash, subscribers). State company numbers only from records. A deck, call, or scan figure is a claim: name the file and date, and never present it as the close.";
  }
  if (lookup === "list_tasks") {
    return "After retrieve_context, you will be required to call list_tasks, then list_objectives if you have it. What is in motion, blocked, or due comes from those tables, not from notes.";
  }
  if (lookup === "query_dataset") {
    return "After retrieve_context, you will be required to call query_dataset. Counts and row filters come from that result, not from reading the export as text.";
  }
  if (lookup === "get_decision") {
    return "After retrieve_context, you will be required to call get_decision. A topic is decided, not decided, or not discussed only when a row says so. If a named date or file is in silent, say that it did not contain the asked fact.";
  }
  return "After retrieve_context, call another tool only if the question needs it. If a named date or file did not contain the asked fact, say so.";
}
