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
| Whole passages, stronger model | whole | gpt-5.4-mini | 22 of 30 | 67% | 64% | 18 s |
| **In the app now:** those two, plus separate writing instructions | whole | gpt-5.4-mini | **21 of 30** | **63%** | **62%** | 15 s |

- Whole passages fixed 5 answers and broke 3, so that gain could be chance. The cut removes 18% of the retrieved text.
- The stronger model then fixed 8 and broke none.
- Separate writing instructions did not raise the score (21 against 22 is within chance). They removed the plans: 21 of 30
  answers opened with one before, none after, and the typical answer fell from 1,355 to 831 characters.
- The first three rows were timed with 15 questions running at once, the last with 5.

The first row is the app before these changes.

## Problems seen before the fixes

- **Plans instead of answers.** The writing step reuses the agent's instructions, which ask for a plan and a search. Four of
  the 30 answers from today's app announced a search and stopped. With `gpt-5.4-mini`, 21 of 30 opened with a plan.
- **Right document, wrong passage.** For qst_0417 and qst_0356 the needed document was found, but not the passage with the answer.
- **One search only.** The agent may search again but almost never does.
- **Grading is strict and imperfect.** In qst_0149 two near-identical announcements give different dates. The app chose the newer
  one; the reference answer uses the older.

## What still fails (9 of 30)

| Reason | Questions |
|---|---|
| Documents missing | qst_0297, qst_0439 (a count), qst_0447 |
| Documents found, but key facts missing from the answer | qst_0352, qst_0356, qst_0292 |
| Documents found, but the answer adds or concludes something that conflicts | qst_0341, qst_0430 |
| Reference answer is debatable | qst_0149 |

## Trial 4.3: read the top documents in full (not in the app)

Search 4.2 plus every passage of the first three documents, up to 15 each. Replayed on 180 questions, the share of facts
whose passage is returned rises from 71.5% to 85.4% (estimated by word overlap), for twice the text.

| 30 questions | Correct | Facts present | Score | Median time | Cost to answer |
|---|---|---|---|---|---|
| 4.2, in the app | 21 | 63% | 62% | 15 s | about 2.7 cents |
| 4.3 | 21 | 65% | 58% | 18 s | about 3.6 cents |

Not adopted: more facts reached the model, but the answers were no better.

| Facts whose passage could be checked | 4.2, before "Be concise" | 4.2, in the app | 4.3 |
|---|---|---|---|
| The model read the passage | 88 | 90 | 109 |
| ...but left the fact out | 11 (12%) | 18 (20%) | 23 (21%) |

The guess was that "Be concise" made the model drop facts. Tested next, and not supported.

## Trial: 4.3, asked for every relevant fact (not in the app)

| 30 questions | Correct | Facts present | Score | Facts read but left out |
|---|---|---|---|---|
| 4.2, in the app | 21 | 63% | 62% | 20% |
| 4.3 | 21 | 65% | 58% | 21% |
| 4.3, "include every fact" | 20 | 68% | 57% | 19% |

Answers grew from 720 to 1,063 characters without becoming more correct. The last four runs scored 20 to 22, so differences
this small cannot be told apart with 30 questions. Tuning on this set stops here, with 4.2 in the app.
