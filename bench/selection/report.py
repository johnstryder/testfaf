#!/usr/bin/env python3
"""Turn replay results into the tables in docs/explore/selection-measurement.md.

    python3 bench/selection/report.py [repo ...]
"""

from __future__ import annotations

import gzip
import heapq
import json
import statistics
import sys
from collections import Counter

from replay import REPOS, ROOT, finished

WAYS = {
    "shard": "Shard tracing, as designed",
    "shard_best": "Shard tracing, best case",
    "file": "Per-file tracing, as designed",
    "file_best": "Per-file tracing, best case",
    "testmon": "pytest-testmon",
    "testmon_strict": "pytest-testmon, full run on any package change",
}


def load(repo: str) -> list[dict]:
    records = []
    for path in sorted((ROOT / repo / "results").glob("*.json.gz")):
        with gzip.open(path, "rt") as handle:
            records.append(json.load(handle))
    for run in (r for record in records for r in record["runs"]):
        run["wall"] = finished(run)
    best_case(records)
    return records


def best_case(records: list[dict]) -> None:
    """The most a file-level trace could skip: rerun only for a changed file the test opened.

    Lookups, directory listings and the full-run list are ignored. Everything reruns
    only if the installed packages or the pytest settings changed, not on a version bump.
    """
    opened: dict[str, set[str]] = {}
    for before, now in zip([None, *records], records):
        reset = not before or any(before[k] != now[k] for k in ("packages", "pytest_config"))
        now["selected"]["new_packages"] = bool(before) and before["packages"] != now["packages"]
        stale = set(now["stale"]) - {"pyproject.toml"}
        new = set(now["files"]) - set(before["files"]) if before else set()

        def runs(key: str, files: list[str]) -> bool:
            return bool(files) and (reset or key not in opened or not new.isdisjoint(files) or not stale.isdisjoint(opened[key]))

        now["selected"]["file_best"] = [f for f in now["files"] if runs(f"file:{f}", [f])]
        now["selected"]["shard_best"] = [i for i, s in enumerate(now["shards"]) if runs(f"shard:{i}", s)]
        opened |= {k: set(v) for k, v in now["opened"].items()}


def outcomes(record: dict, mode: str) -> dict[tuple[str, str], str]:
    return {
        (file, test): outcome
        for r in record["runs"] if r["mode"] == mode
        for file, tests in r["tests"].items() for test, outcome in tests.items()
    }


def selected(record: dict) -> dict[str, set[str]]:
    """The test files each way would run at this commit."""
    picked, shards, every = record["selected"], record["shards"], set(record["files"])
    ran = {f for f, _ in outcomes(record, "testmon")}
    of = lambda ids: {f for i in ids for f in shards[int(i)]}  # noqa: E731
    return {
        "shard": of(picked["shard"]), "shard_best": of(picked["shard_best"]),
        "file": every if record["full_run"] else set(picked["file"]),
        "file_best": set(picked["file_best"]), "testmon": ran,
        # testmon ignores patch releases of installed packages. This row does not.
        "testmon_strict": every if picked["new_packages"] else ran,
    }


def wall(times: list[float], slots: int = 16) -> float:
    ends = [0.0] * slots
    for t in sorted(times, reverse=True):
        heapq.heappush(ends, heapq.heappop(ends) + t)
    return max(ends)


def misses(records: list[dict]) -> list[dict]:
    """Tests whose result differs from the parent commit's full run, in files a way skipped."""
    found = []
    for before, now in zip(records, records[1:]):
        old, new, picks = outcomes(before, "full"), outcomes(now, "full"), selected(now)
        ran = set(outcomes(now, "testmon"))
        for key, result in new.items():
            if old.get(key) == result:
                continue
            by = [w for w in WAYS if (key not in ran and (w == "testmon" or key[0] not in picks[w]) if w.startswith("testmon") else key[0] not in picks[w])]
            if by:
                found.append({"index": now["index"], "sha": now["sha"][:8], "file": key[0], "test": key[1],
                              "was": old.get(key, "absent"), "now": result, "ways": by})
    return found


def verdict(miss: dict, answers: dict) -> str:
    """Real if the file, rerun alone, always gives one result before the commit and another after."""
    sides = []
    for side in (miss["index"] - 1, miss["index"]):
        reruns = answers.get(f"{side}|{miss['index']}|{miss['file']}", [])
        sides.append({r.get(miss["test"], "absent") for r in reruns} or {"absent"})
    if len(sides[0]) > 1 or len(sides[1]) > 1:
        return "flaky"
    return "real" if sides[0] != sides[1] else "not repeatable"


def summarize(repo: str) -> None:
    records = load(repo)
    replayed = records[1:]
    if not replayed:
        return
    # The replay says what runs. The separate cost pass says what tracing it costs.
    cost = {way: {k: statistics.mean(v) for k, v in t.items()} for way, t in json.loads((ROOT / repo / "cost.json").read_text()).items()}
    untraced = sum(cost["full"].values())
    slower = {way: sum(cost[way].values()) / untraced for way in ("shard", "design", "file")}
    typical = statistics.median(cost["file"].values())  # for files deleted before the last commit
    rows = {w: Counter() for w in WAYS}
    full = Counter()
    first = {m: sum(r["wall"] for r in records[0]["runs"] if r["mode"] == m) for m in ("full", "testmon")}
    for record in replayed:
        plain = {r["id"].split(":")[1]: r["wall"] for r in record["runs"] if r["mode"] == "full"}
        full["time"] += sum(plain.values()); full["wall"] += wall([*plain.values()])
        with_tests = {f for f, _ in outcomes(record, "full")}
        for way, files in selected(record).items():
            row = rows[way]
            if way.startswith("testmon"):
                times = [r["wall"] for r in record["runs"] if r["mode"] == "testmon"]
                if way == "testmon_strict" and record["selected"]["new_packages"]:
                    times = [t * first["testmon"] / first["full"] for t in plain.values()]
            elif way.startswith("shard"):
                picked = [plain[str(i)] for i, s in enumerate(record["shards"]) if files.intersection(s)]
                row["free"] += sum(picked)
                times = [t * slower["shard"] for t in picked]
            else:
                times = [cost["file"].get(f, typical) for f in files]
            row["time"] += sum(times); row["wall"] += wall(times)
            base = with_tests if way.startswith("testmon") else set(record["files"])
            row["skipped"] += len(base - files); row["of"] += len(base)
            row["all"] += base <= files; row["none"] += not files & base
    answers_file = ROOT / repo / "confirm.json"
    answers = json.loads(answers_file.read_text()) if answers_file.exists() else None
    missed = misses(records)
    for m in missed:
        m["verdict"] = verdict(m, answers) if answers is not None else "unchecked"

    n = len(replayed)
    python = sum(any(p.endswith(".py") for p in r["changed"]) for r in replayed)
    print(f"\n## {repo}\n\n{n} commits ({python} touch Python), {len(replayed[-1]['files'])} test files, "
          f"{len(outcomes(replayed[-1], 'full'))} tests. Full run: {full['time'] / n:.0f} s of machine time, {full['wall'] / n:.0f} s wall on 16 slots.\n")
    print("| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |")
    print("|---|---:|---:|---:|---:|---:|---:|")
    for way, name in WAYS.items():
        row = rows[way]
        real = sum(m["verdict"] == "real" and way in m["ways"] for m in missed)
        print(f"| {name} | {row['skipped'] / row['of']:.1%} | {1 - row['time'] / full['time']:.1%} | {1 - row['wall'] / full['wall']:.1%} "
              f"| {row['all']}/{n} | {row['none']}/{n} | {real} |")
    print(f"\nTracing a shard costs {slower['shard'] - 1:+.0%} with this script's strace and {slower['design'] - 1:+.0%} with the design's. "
          f"One traced process per file costs {slower['file'] - 1:+.0%}. testmon's first run costs {first['testmon'] / first['full'] - 1:+.0%}.")
    print(f"If tracing cost nothing, shard tracing would save {1 - rows['shard']['free'] / full['time']:.1%} as designed "
          f"and {1 - rows['shard_best']['free'] / full['time']:.1%} at best. With the design's strace it saves "
          f"{1 - rows['shard']['free'] * slower['design'] / full['time']:.1%} as designed.")
    why = Counter()
    for r in replayed:
        why.update(w.split(":")[0] + ": " + w.split(": ")[1] if w.startswith("full-run") else w for w in set(r["selected"]["shard"].values()))
    print(f"\nWhy shards ran (commits): {dict(why.most_common(8))}")
    bad = Counter((r["mode"], "hung after its last test" if r["hung"] else "timed out" if r["timed_out"] else f"exit {r['exit']}")
                  for rec in records for r in rec["runs"] if r["exit"] not in (0, 1, 5))
    print(f"Broken processes: { {' '.join(k): v for k, v in bad.items()} }; failing tests in full runs: "
          f"{[sum(o in ('failure', 'error') for o in outcomes(r, 'full').values()) for r in records]}")
    changed, added = 0, 0
    for before, now in zip(records, records[1:]):
        old, new = outcomes(before, "full"), outcomes(now, "full")
        changed += sum(k in old and old[k] != v for k, v in new.items())
        added += len(new.keys() - old.keys())
    print(f"Tests whose result changed between commits, skipped or not: {changed}, plus {added} new tests.")
    print(f"Skipped tests whose result changed: {dict(Counter(m['verdict'] for m in missed))}")
    for m in missed[:60]:
        print(f"  {m['verdict']}: {m['sha']} {m['file']} {m['test'].split('::')[-1][:70]} {m['was']} -> {m['now']} missed by {m['ways']}")
    print("\n| Commit | Python files changed | " + " | ".join(WAYS) + " |")
    print("|---|---:|" + "---:|" * len(WAYS))
    for r in replayed:
        picks = selected(r)
        cells = [f"{len(picks[w])}/{len(r['files'])}" for w in WAYS]
        print(f"| {r['sha'][:8]} | {sum(p.endswith('.py') for p in r['changed'])}/{len(r['changed'])} | " + " | ".join(cells) + " |")


if __name__ == "__main__":
    for name in sys.argv[1:] or REPOS:
        summarize(name)
