"""Download only the documents and questions listed in selection.json.

Uses the benchmark's Git repository, not its release archive: the archive drops
the owner, participant, and channel fields that permissions are built from.

    python3 bench/enterpriserag/fetch_subset.py
"""
import json
import shutil
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"
REPO = "https://github.com/onyx-dot-app/EnterpriseRAG-Bench"
COMMIT = "d36685e273713975ee20299bbf1ab64165575b3c"
SOURCES = "generated_data/sources/"
EXTRAS = ["questions.jsonl", "generated_data/employee_directory.yaml", "LICENSE"]


def git(*args, **kw):
    return subprocess.run(["git", "-C", str(DATA / "repo"), *args], check=True, **kw)


def main():
    selection = json.loads((HERE / "selection.json").read_text())
    (DATA / "repo").mkdir(parents=True, exist_ok=True)
    git("init", "-q")
    # Blobless and shallow: file contents arrive only for the paths checked out below.
    git("fetch", "-q", "--depth", "1", "--filter=blob:none", REPO, COMMIT)
    git("config", "remote.origin.url", REPO)
    git("config", "remote.origin.promisor", "true")
    git("config", "remote.origin.partialclonefilter", "blob:none")
    paths = [SOURCES + p for p in selection["documents"].values()] + EXTRAS
    # Checkout alone would request each missing file separately, so get them all in one go.
    wanted_paths = set(paths)
    listing = git("ls-tree", "-r", "-z", COMMIT, "--", SOURCES, *EXTRAS, capture_output=True).stdout.decode()
    entries = (line.split("\t", 1) for line in listing.split("\0") if line)
    blobs = {path: meta.split()[2] for meta, path in entries if path in wanted_paths}
    assert blobs.keys() == wanted_paths, f"missing from the benchmark: {wanted_paths - blobs.keys()}"
    git("-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "origin", "--no-tags", "--no-write-fetch-head",
        "--filter=blob:none", "--stdin", input="\n".join(sorted(set(blobs.values()))).encode())
    git("--literal-pathspecs", "checkout", COMMIT, "--pathspec-from-file=-", "--pathspec-file-nul",
        input="\0".join(paths).encode())

    count = 0
    with open(DATA / "documents.jsonl", "w", encoding="utf-8") as out:
        for doc_id, path in selection["documents"].items():
            doc = json.loads((DATA / "repo" / SOURCES / path).read_text(encoding="utf-8"))
            assert doc["dataset_doc_uuid"] == doc_id, f"{path} is not {doc_id}"
            out.write(json.dumps({"id": doc_id, "source": path.split("/")[0], "path": path, "doc": doc}, ensure_ascii=False) + "\n")
            count += 1

    wanted = {i: split for split in ("dev", "test", "fresh") for i in selection[split]}
    kept = {"dev": [], "test": [], "fresh": []}
    for line in (DATA / "repo" / "questions.jsonl").read_text(encoding="utf-8").splitlines():
        split = wanted.get(json.loads(line)["question_id"])
        if split:
            kept[split].append(line)
    for split, lines in kept.items():
        (DATA / f"questions.{split}.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    shutil.copy(DATA / "repo" / EXTRAS[1], DATA / "employee_directory.yaml")
    shutil.rmtree(DATA / "repo")
    print(f"{count} documents, {len(kept['dev'])} dev, {len(kept['test'])} test and {len(kept['fresh'])} fresh questions in {DATA}")


if __name__ == "__main__":
    main()
