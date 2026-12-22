"""Split the pinned dataset into bench/suites/dev.txt and holdout.txt, once.

    uv run --project bench --frozen python bench/split.py

This reads two fields of each cached task.toml, [task].name and
[metadata].difficulty, and opens nothing else in a task directory. It prints
counts, never an id. Python because the standard library has a TOML parser;
everything else in bench/ that monad owns is TypeScript.

The order inside a difficulty is sha256("<seed>:<id>"), not random.shuffle, so
that bench/test/suites.test.ts can recompute the split in another language and
fail when somebody edits a list by hand.

It refuses to run when the lists exist. The split is never redone: a second
split would move tasks the loop was tuned on into the holdout.
"""

import hashlib
import json
import os
import sys
import tomllib
from collections import Counter
from pathlib import Path

BENCH = Path(__file__).resolve().parent
SUITES = BENCH / "suites"
DIFFICULTIES = ("easy", "medium", "hard")


def cache_tasks_dir() -> Path:
    root = os.environ.get("MONAD_BENCH_CACHE") or "~/.cache/monad-bench"
    return Path(root).expanduser() / "tasks"


def read_tasks(org_dir: Path) -> dict[str, str]:
    """Task id to difficulty. Cache layout: <org>/<id>/<digest>/task.toml."""
    tasks: dict[str, str] = {}
    for path in sorted(org_dir.glob("*/*/task.toml")):
        with path.open("rb") as file:
            doc = tomllib.load(file)
        task_id = doc["task"]["name"].removeprefix(f"{org_dir.name}/")
        difficulty = doc["metadata"]["difficulty"]
        if task_id != path.parent.parent.name:
            raise SystemExit("split: a task name differs from its directory name")
        if task_id in tasks:
            raise SystemExit("split: a task is cached twice; start from a clean cache")
        if difficulty not in DIFFICULTIES:
            raise SystemExit("split: a task has an unknown difficulty")
        tasks[task_id] = difficulty
    return tasks


def quotas(counts: dict[str, int], size: int) -> dict[str, int]:
    """Share `size` in proportion to `counts`, by largest remainder."""
    total = sum(counts.values())
    exact = {name: counts[name] * size / total for name in counts}
    result = {name: int(value) for name, value in exact.items()}
    by_remainder = sorted(counts, key=lambda name: result[name] - exact[name])
    for name in by_remainder[: size - sum(result.values())]:
        result[name] += 1
    return result


def split(tasks: dict[str, str], size: int, seed: int) -> tuple[list[str], list[str]]:
    share = quotas({d: list(tasks.values()).count(d) for d in DIFFICULTIES}, size)
    dev: list[str] = []
    for difficulty in DIFFICULTIES:
        ids = [task_id for task_id, value in tasks.items() if value == difficulty]
        ids.sort(key=lambda task_id: hashlib.sha256(f"{seed}:{task_id}".encode()).hexdigest())
        dev += ids[: share[difficulty]]
    return sorted(dev), sorted(set(tasks) - set(dev))


def main() -> None:
    dataset = json.loads((BENCH / "dataset.json").read_text())
    files = {"dev": SUITES / "dev.txt", "holdout": SUITES / "holdout.txt"}
    if any(path.exists() for path in files.values()):
        raise SystemExit("split: the suites exist already, and the split is never redone")
    tasks = read_tasks(cache_tasks_dir() / dataset["task_org"])
    if len(tasks) != dataset["task_count"]:
        raise SystemExit(
            f"split: expected {dataset['task_count']} cached tasks, found {len(tasks)}"
        )
    dev, holdout = split(tasks, dataset["dev_count"], dataset["split_seed"])
    SUITES.mkdir(exist_ok=True)
    for suite, ids in (("dev", dev), ("holdout", holdout)):
        counts = Counter(tasks[task_id] for task_id in ids)
        summary = ", ".join(f"{d} {counts[d]}" for d in DIFFICULTIES)
        header = [
            f"# {suite} suite: {len(ids)} tasks ({summary})",
            f"# dataset: {dataset['name']}@{dataset['ref']}",
            f"# dataset revision {dataset['revision']}, release {dataset['release']}",
            f"# seed: {dataset['split_seed']}, written once by bench/split.py. Never edit, never re-split.",
        ]
        files[suite].write_text("\n".join([*header, *ids]) + "\n", newline="\n")
        print(f"{suite}: {len(ids)} tasks ({summary})")


if __name__ == "__main__":
    sys.exit(main())
