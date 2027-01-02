# Written answers

`npm run bench:answers -- --name <run>` sends each question through the app's real agent, then grades the text it writes.

30 fixed questions from the tuning sets, covering all ten types. Rare types are over-represented, so the totals are not
the benchmark's own mix. None of the 100 held-out test questions are used.

## Grading

The benchmark's own prompts, judged by `gpt-5.4`, without its document-correction step:

1. Remove citations from the answer.
2. **Correct?** One judge compares it with the reference answer. A wrong or conflicting figure fails it.
3. **Complete?** Each expected fact is checked separately.
4. **Score:** the share of facts present if the answer is correct, otherwise zero.

## First results (search 4.2, 2027-01-02)

| Run | Passages | Answer model | Correct | Facts present | Score | Median time |
|---|---|---|---|---|---|---|
| The app as it is | cut to 700 characters | gpt-4o-mini | 12 of 30 | 34% | 31% | 23 s |
| Whole passages | whole | gpt-4o-mini | 14 of 30 | 42% | 36% | 23 s |
| Whole passages, stronger model | whole | gpt-5.4-mini | **22 of 30** | **67%** | **64%** | 18 s |

- Whole passages fixed 5 answers and broke 3, so that gain could be chance. The cut removes 18% of the retrieved text.
- The stronger model then fixed 8 and broke none.
- Times were measured with 15 questions running at once.

Only the first row is what the app does today. The other two are trials.

## Problems seen

- **Plans instead of answers.** The writing step reuses the agent's instructions, which ask for a plan and a search. Four of
  the 30 answers from today's app announced a search and stopped. With `gpt-5.4-mini`, 21 of 30 opened with a plan.
- **Right document, wrong passage.** For qst_0417 and qst_0356 the needed document was found, but not the passage with the answer.
- **One search only.** The agent may search again but almost never does.
- **Grading is strict and imperfect.** In qst_0149 two near-identical announcements give different dates. The app chose the newer
  one; the reference answer uses the older.
