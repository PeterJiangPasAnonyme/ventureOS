"""Choose the questions and documents for our EnterpriseRAG-Bench subset.

Writes selection.json, which is committed so every run uses the same data.
Needs the benchmark's questions.jsonl and uuid_index.json, plus the published
answers of the BM25 and vector baselines, whose retrieved documents become the
hard distractors.

    python3 select_subset.py --questions Q --index I --baseline A --baseline B
"""
import argparse
import json
import random
from collections import Counter, defaultdict
from pathlib import Path

SEED = 20261226
DEV, TEST, DOCUMENTS = 60, 100, 5000
# Second round, added before any tuning: more dev questions and documents. It only
# ever adds, so the first round and the held-out test set stay exactly as drawn.
MORE_DEV, ALL_DOCUMENTS = 90, 10000


def rows(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def stratified(questions, size, rng):
    """Same mix of question types as the full set (largest remainder), at least one each."""
    groups = defaultdict(list)
    for q in questions:
        groups[q["question_type"]].append(q["question_id"])
    exact = {t: size * len(ids) / len(questions) for t, ids in groups.items()}
    take = {t: max(1, int(x)) for t, x in exact.items()}
    for t in sorted(exact, key=lambda t: (int(exact[t]) - exact[t], t)):
        if sum(take.values()) >= size:
            break
        take[t] += 1
    assert sum(take.values()) == size, take
    return sorted(i for t in sorted(groups) for i in rng.sample(sorted(groups[t]), take[t]))


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--questions", required=True)
    p.add_argument("--index", required=True)
    p.add_argument("--baseline", action="append", required=True)
    args = p.parse_args()

    rng = random.Random(SEED)
    questions = rows(args.questions)
    index = json.loads(Path(args.index).read_text(encoding="utf-8"))

    test = stratified(questions, TEST, rng)
    held_out = set(test)
    dev = stratified([q for q in questions if q["question_id"] not in held_out], DEV, rng)
    baselines = [a for path in args.baseline for a in rows(path)]

    def documents_for(chosen):
        """Documents these questions require, and the wrong ones the baselines retrieved for them."""
        gold = {d for q in questions if q["question_id"] in chosen for d in q["expected_doc_ids"]}
        missing = gold - index.keys()
        assert not missing, f"required documents missing from the index: {missing}"
        hard = {d for a in baselines if a["question_id"] in chosen for d in a.get("document_ids") or []}
        return gold, (hard & index.keys()) - gold

    def fill(docs, size):
        # Uniform over the whole corpus, so filler keeps the real mix of sources.
        return docs | set(rng.sample(sorted(index.keys() - docs), size - len(docs)))

    gold, hard = documents_for(held_out | set(dev))
    docs = fill(gold | hard, DOCUMENTS)

    first = held_out | set(dev)
    dev = sorted(dev + stratified([q for q in questions if q["question_id"] not in first], MORE_DEV, rng))
    gold, hard = documents_for(held_out | set(dev))
    docs = fill(docs | gold | hard, ALL_DOCUMENTS)
    assert not held_out & set(dev) and len(dev) == DEV + MORE_DEV

    out = Path(__file__).with_name("selection.json")
    selection = {"seed": SEED, "dev": dev, "test": test, "documents": {d: index[d] for d in sorted(docs)}}
    out.write_text(json.dumps(selection, indent=1) + "\n")

    kinds = {q["question_id"]: q["question_type"] for q in questions}
    print("dev ", dict(Counter(kinds[i] for i in dev)))
    print("test", dict(Counter(kinds[i] for i in test)))
    print(f"required {len(gold)}, hard distractors {len(hard)}, other {len(docs - gold - hard)}")
    print("sources", dict(Counter(path.split("/")[0] for path in selection["documents"].values())))


if __name__ == "__main__":
    main()
