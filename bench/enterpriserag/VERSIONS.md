# Search versions

The first digit changes when the search method changes; the second when only its rules or limits do.
Scores are the share of questions for which search returned every needed document.

| Version | What changed | 141 tuning questions, 10,000 documents |
|---|---|---|
| 0.0 | Starting point. Uploaded documents were never searched | 0.0% |
| 1.0 | Uploads are searched. Meaning + unweighted keywords, two similarity cutoffs, 6 passages | 55.3% |
| 1.1 | Stop adding every document from a date the question mentions | 55.3% |
| 1.2 | Apply the per-document cap before the limit | 56.0% |
| 1.3 | Remove both similarity cutoffs | 64.5% |
| 1.4 | Return 15 passages instead of 6 | 70.9% |
| **2.0** | BM25 keyword search, with 24 keyword candidates instead of 8 | **78.7%** |

0.0, 1.0 and 2.0 were measured with the app's real search. 1.1 to 1.4 were replayed from saved candidates.

## Check on questions no version was tuned on

Version 2.0 was built before these 39 questions were drawn. They came with 641 more documents
(10,641 in total), so the tuning questions were rerun on the same documents. 1.0 is replayed; 2.0 is a real run.

| Questions | 1.0 | 2.0 |
|---|---|---|
| 39 new questions, none basic or reworded | 56.4% (22) | 69.2% (27) |
| 141 tuning questions | 55.3% (78) | 78.0% (110) |

## Trials that use a model

All 180 questions (141 tuning and 39 newer), 10,641 documents, 15 passages, `gpt-5.4-mini`. Replayed from saved
model answers with `replay_models.py`. "Weighted" follows the mix of question types in the full benchmark.

| Version | What it adds to 2.0 | Found every document | Weighted | Fixed / broken vs 2.0 |
|---|---|---|---|---|
| 2.0 | | 76.1% (137) | 77.6% | |
| 3.0 | Rephrase the question 2 to 5 ways | 77.8% (140) | 79.0% | 6 / 3 |
| 3.1 | Rerank the top 50 passages | 81.7% (147) | 83.0% | 10 / 0 |
| 3.2 | Guess the answering document and search with it | 78.3% (141) | 80.2% | 7 / 3 |
| 4.0 | Rephrase, then rerank | 81.7% (147) | 82.6% | 11 / 1 |
| **4.1** | **Guess the document, then rerank** | **85.6% (154)** | **87.2%** | **18 / 1** |

The guess can contain invented facts. It is only used to search and must never reach the answer.

## 4.1 in the app

Real runs on the same 180 questions. Model answers vary between runs, so the result differs slightly from the replay.

| Question type | 2.0 (replayed) | 4.1 (real run) |
|---|---|---|
| **All, weighted** | **77.6%** | **86.8%** |
| All, unweighted | 137 of 180 | 152 of 180 |

4.1 fixed 18 questions and broke 3. A search takes about 5.2 s (median, 4 at once) instead of 0.8 s, and costs about 1.1 cents.

In the trial, 53 of 180 guesses held numbers or dates the question did not, although the prompt forbids it. The app
now removes them in code (`withoutInventedNumbers`). That did not change the 3.2 score. Invented names are not caught.
Passages found through the guess are labelled with the question, so the guess text never reaches the answering model.

### What 4.1 still failed

28 questions, 68 missing documents:

| Group | Questions | Missing documents |
|---|---|---|
| "List or count every..." questions, which need up to 10 documents | 5 | 33 |
| Answer spread over several documents | 16 | 28 |
| One document, usually described in roundabout words | 7 | 7 |

## 4.2: more documents, without hiding parts of long ones

The reranker reads the best 50 passages plus the best passage from 25 further documents. Search returns 20 passages:
the reranker's picks first (up to 5 per document), then places for documents it did not pick.

Real runs on the same 180 questions:

| Version | Passages reranked | Found every document | Weighted | Missing documents | Median time | Cost per search |
|---|---|---|---|---|---|---|
| 4.1 | 50 | 84.4% (152) | 86.8% | 68 | 5.2 s | 1.1 cents |
| 4.2 trial | 50 | 86.1% (155) | 87.3% | 54 | 5.8 s | 1.1 cents |
| **4.2** | **75** | **87.8% (158)** | **89.0%** | **49** | **6.1 s** | **1.4 cents** |

4.2 fixed 9 questions and broke 3 compared with 4.1. Whether 75 beats 50 is not settled: in the replay, 50 scored 160 and 75
scored 158. Model answers vary between runs by a few questions.

**Rejected: one passage per document in the shortlist.** It put every needed document in front of the reranker for 166
questions instead of 161, but the passages holding the answer's facts fell from 79% to 39% (estimated by word overlap with
the benchmark's list of facts). The document score alone would have hidden this. Limits based on document length gave 45% to 55%.

Still failing with 4.2: 5 list or count questions (27 documents), 8 others that need several documents (13), and 9 that need one (9).

## 4.3: tried, not adopted

Returned the top three documents in full. Written answers did not improve; see `ANSWERS.md`.
