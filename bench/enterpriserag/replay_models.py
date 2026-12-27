"""Compares the versions that use a model (3.x and 4.x) on all 180 questions, from saved answers.

Run bench:collect and bench:expand first, for both question sets, then: python3 bench/enterpriserag/replay_models.py
"""
import json
import statistics
from collections import defaultdict
from pathlib import Path

import replay

DATA = Path(__file__).parent / "data"
LIMIT, PER_DOCUMENT, RRF_K = 15, 3, 60
# Questions of each type in the full benchmark, to weight the overall score.
FULL = dict(basic=175, semantic=125, intra_document_reasoning=40, project_related=40, constrained=30,
            conflicting_info=20, completeness=20, miscellaneous=20)


def load(name):
    return {k: v for split in ("dev", "fresh") for k, v in json.loads((DATA / f"{name}.{split}.json").read_text()).items()}


questions = [q for split in ("dev", "fresh") for q in json.loads((DATA / f"candidates.{split}.json").read_text())["questions"]]
rewrites, guesses = load("rewrites"), load("document")
single, multi, document = load("rerank-single"), load("rerank-multi"), load("rerank-document")
doc = {h["chunk"]: h["doc"] for q in questions for l in [q, *rewrites[q["id"]]["lists"], *guesses[q["id"]]["lists"]]
       for k in ("vector", "bm25") for h in l[k]}
doc.update({h["chunk"]: h["doc"] for q in questions for h in q["today"]})


def fuse(lists, depth=24):
    points = defaultdict(float)
    for l in lists:
        for k in ("vector", "bm25"):
            for i, h in enumerate(l[k][:depth]):
                points[h["chunk"]] += 1 / (RRF_K + i)
    return sorted(points, key=lambda c: -points[c])


def cap(order):
    """Up to three passages per document, until the limit is reached."""
    count, out = defaultdict(int), []
    for c in dict.fromkeys(order):
        if len(out) < LIMIT and count[doc[c]] < PER_DOCUMENT:
            count[doc[c]] += 1
            out.append(c)
    return out


def take_turns(lists):
    ranked = [fuse([l]) for l in lists]
    return cap([r[i] for i in range(max(map(len, ranked))) for r in ranked if i < len(r)])


def reranked(saved):
    """The reranker's picks first, then the remaining candidates in their original order."""
    return lambda q: cap(saved[q["id"]]["picked"] + saved[q["id"]]["from"])


VERSIONS = {
    "2.0 BM25": lambda q: [h["chunk"] for h in replay.run(q, **replay.VERSIONS["2.0"])],
    "3.0 rephrase": lambda q: take_turns([q, *rewrites[q["id"]]["lists"]]),
    "3.1 rerank": reranked(single),
    "3.2 guess document": lambda q: take_turns([q, *guesses[q["id"]]["lists"]]),
    "4.0 rephrase + rerank": reranked(multi),
    "4.1 guess + rerank": reranked(document),
}

if __name__ == "__main__":
    first = None
    for name, search in VERSIONS.items():
        ok = [set(q["required"]) <= {doc[c] for c in search(q)} for q in questions]
        first = first or ok
        by = {t: (sum(o for o, q in zip(ok, questions) if q["type"] == t), sum(q["type"] == t for q in questions)) for t in FULL}
        weighted = sum(FULL[t] * a / n for t, (a, n) in by.items()) / sum(FULL.values())
        fixed, broke = sum(a > b for a, b in zip(ok, first)), sum(a < b for a, b in zip(ok, first))
        tuned = sum(q["type"] and o for o, q in list(zip(ok, questions))[:141])
        print(f"{name:22} {sum(ok)}/{len(ok)} {sum(ok) / len(ok):.1%} weighted {weighted:.1%} (141: {tuned}, 39: {sum(ok[141:])}) +{fixed}/-{broke}",
              " ".join(f"{t[:9]} {a}/{n}" for t, (a, n) in by.items()))
    for name, saved in (("rephrase", rewrites), ("guess", guesses), ("rerank", document)):
        print(f"{name}: median {statistics.median(r['ms'] for r in saved.values()):.0f} ms")
