/**
 * Compact tool JSON into the only material the write pass may use.
 */

export function compactEvidence(
  observations: Array<{ tool: string; result: unknown }>
): Record<string, unknown> {
  const pack: Record<string, unknown> = {
    records: [] as unknown[],
    claims: [] as unknown[],
    decisions: [] as unknown[],
    silent: [] as unknown[],
    tasks: [] as unknown[],
    objectives: [] as unknown[],
    sources: [] as unknown[],
    web: [] as unknown[],
    competitors: [] as unknown[],
    dataset: null as unknown,
  };

  for (const { tool, result } of observations) {
    if (!result || typeof result !== "object") continue;
    const r = result as Record<string, unknown>;
    if (tool === "retrieve_context") {
      const sources = Array.isArray(r.sources) ? r.sources : [];
      (pack.sources as unknown[]).push(
        ...sources.map((s) => {
          const row = s as Record<string, unknown>;
          return {
            documentTitle: row.documentTitle,
            kind: row.kind,
            dated: row.dated,
            excerpt: row.excerpt,
            ...(row.forced ? { namedInQuestion: true } : {}),
          };
        })
      );
      if (Array.isArray(r.silent)) (pack.silent as unknown[]).push(...r.silent);
    }
    if (tool === "get_metric") {
      if (Array.isArray(r.records)) (pack.records as unknown[]).push(...r.records);
      if (Array.isArray(r.claims)) (pack.claims as unknown[]).push(...r.claims);
    }
    if (tool === "get_decision") {
      if (Array.isArray(r.decisions)) (pack.decisions as unknown[]).push(...r.decisions);
      if (Array.isArray(r.silent)) (pack.silent as unknown[]).push(...r.silent);
    }
    if (tool === "list_tasks" && Array.isArray(r.tasks)) (pack.tasks as unknown[]).push(...r.tasks);
    if (tool === "list_objectives" && Array.isArray(r.objectives)) {
      (pack.objectives as unknown[]).push(...r.objectives);
    }
    if (tool === "query_dataset") pack.dataset = r;
    if (tool === "web_search" && Array.isArray(r.results)) (pack.web as unknown[]).push(...r.results);
    if (tool === "list_competitors" && Array.isArray(r.competitors)) {
      (pack.competitors as unknown[]).push(...r.competitors);
    }
  }

  for (const key of Object.keys(pack)) {
    if (Array.isArray(pack[key]) && (pack[key] as unknown[]).length === 0) delete pack[key];
  }
  if (pack.dataset == null) delete pack.dataset;
  return pack;
}

export const EVIDENCE_WRITE = `
You write the answer from the Evidence JSON only. No other knowledge. All searching is finished: you cannot look anything up, so never describe a plan, a search, or what you will do.
Rules:
- Start with the direct answer to the question. Cover every part of it, with the exact names, figures, conditions, and steps the evidence gives.
- If the evidence does not answer the question, or answers only part of it, say plainly which part is missing. Do not offer something similar as if it were the answer.
- Before using a source, check that it is about the same customer, incident, product, and region as the question.
- When sources disagree, give the newest and say what the older one said, with both dates.
- Copy display figures from records exactly (e.g. $108.0M, $9.39M, 8.7%, $12.24M, $16.4M, 52,300). Those are the close.
- A claim is only what that file said, with its date. Never present a claim as the close. If you mention deck round numbers ($120M, 55,000, $18M), say they are not the close.
- A decision row is the status of that topic. not_decided means it was not decided. not_discussed / silent means that file and date did not contain the asked fact — say so, naming the file and date.
- Tasks and due dates come from the tasks list. Do not invent owners or dates.
- Answer only what was asked. Leave out evidence that does not bear on the question.
- Cite document titles with their dates.
- If two rules appear (school contract vs normal bookers), keep them separate. Do not merge them.
`.trim();
