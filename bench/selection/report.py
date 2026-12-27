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
    "shard_best": "Shard tracing, looser rules",
    "file": "Per-file tracing, as designed",
    "file_best": "Per-file tracing, looser rules",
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
    """Looser rules than the plan's: rerun only for a changed file the test opened, and never for pyproject.toml itself.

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
            by = [w for w in WAYS if key[0] not in picks[w]]
            if key not in ran:  # testmon picks tests, not files
                by += [w for w in ("testmon", "testmon_strict") if w not in by and not (w == "testmon_strict" and now["selected"]["new_packages"])]
            if by:
                found.append({"index": now["index"], "sha": now["sha"][:8], "file": key[0], "test": key[1],
                              "was": old.get(key, "absent"), "now": result, "ways": by})
    return found


def verdict(miss: dict, answers: dict) -> str:
    """Real if the file, rerun alone, always gives one result before the commit and another after."""
    before, after = ({r.get(miss["test"], "absent") for r in answers.get(f"{side}|{miss['index']}|{miss['file']}", [])}
                     for side in (miss["index"] - 1, miss["index"]))
    if not before and miss["was"] == "absent":
        before = {"absent"}
    if not before or not after:
        return "unchecked"
    if len(before) > 1 or len(after) > 1:
        return "flaky"
    return "real" if before != after else "not repeatable"


def totals(records: list[dict], cost: dict, first: dict, parse: dict) -> tuple[dict[str, Counter], Counter]:
    """Add up the time each way would take. Tracing times are estimates.

    A shard costs this commit's untraced time x its own slowdown at the last commit. A file costs its
    traced time at the last commit. Both add the mean time the replay took to read that trace.
    """
    rows, full = {w: Counter() for w in WAYS}, Counter()
    typical = statistics.median(cost["file"].values())  # for files deleted before the last commit
    parse_typical = statistics.median(v for k, v in parse.items() if k.startswith("file:"))
    slower = lambda way, i: cost[way][i] / cost["full"][i]  # noqa: E731
    for record in records:
        plain = {r["id"].split(":")[1]: r["wall"] for r in record["runs"] if r["mode"] == "full"}
        full["time"] += sum(plain.values()); full["wall"] += wall([*plain.values()])
        base = {f for f, _ in outcomes(record, "full")}.intersection(record["files"])
        for way, files in selected(record).items():
            row = rows[way]
            if way.startswith("testmon"):
                times = [r["wall"] for r in record["runs"] if r["mode"] == "testmon"]
                if way == "testmon_strict" and record["selected"]["new_packages"]:
                    times = [t * first["testmon"] / first["full"] for t in plain.values()]
                row["slower"] += sum(times) > sum(plain.values())
            elif way.startswith("shard"):
                picked = {str(i): plain[str(i)] for i, s in enumerate(record["shards"]) if files.intersection(s)}
                row["free"] += sum(picked.values())
                row["design"] += sum(t * slower("design", i) + parse[f"shard:{i}"] for i, t in picked.items())
                times = [t * slower("shard", i) + parse[f"shard:{i}"] for i, t in picked.items()]
            else:
                times = [cost["file"].get(f, typical) + parse.get(f"file:{f}", parse_typical) for f in files]
            row["time"] += sum(times); row["wall"] += wall(times)
            row["skipped"] += len(base - files); row["of"] += len(base)
            row["all"] += base <= files; row["none"] += not files & base
    return rows, full


def summarize(repo: str) -> None:
    records = load(repo)
    replayed = records[1:]
    if not replayed:
        return
    # The replay says what runs. The separate cost pass says what tracing it costs.
    cost = {way: {k: statistics.mean(v) for k, v in t.items()} for way, t in json.loads((ROOT / repo / "cost.json").read_text()).items()}
    slower = {way: sum(cost[way].values()) / sum(cost["full"].values()) for way in ("shard", "design", "file")}
    first = {m: sum(r["wall"] for r in records[0]["runs"] if r["mode"] == m) for m in ("full", "testmon")}
    reads: dict[str, list[float]] = {}
    for r in (r for rec in records for r in rec["runs"] if "parse" in r):
        reads.setdefault(r["id"], []).append(r["parse"])
    parse = {k: statistics.mean(v) for k, v in reads.items()}
    rows, full = totals(replayed, cost, first, parse)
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
    print("\n| Machine time saved | All commits | Commits that touch Python | Other commits |\n|---|---:|---:|---:|")
    touch = [r for r in replayed if any(p.endswith(".py") for p in r["changed"])]
    groups = [totals(g, cost, first, parse) for g in (replayed, touch, [r for r in replayed if r not in touch])]
    for name, way, key in (("The plan, its own strace", "shard", "design"), ("The plan, lighter strace", "shard", "time"), ("The plan, free tracing", "shard", "free"),
                           ("Looser rules, lighter strace", "shard_best", "time"), ("Looser rules, free tracing", "shard_best", "free"), ("pytest-testmon", "testmon", "time")):
        print(f"| {name} | " + " | ".join(f"{1 - r[way][key] / f['time']:.1%}" for r, f in groups) + " |")
    print(f"\nThe plan's full-run list fired on {sum(bool(r['full_run']) for r in replayed)}/{n} commits. "
          f"testmon took longer than a full run on {rows['testmon']['slower']}/{n}.")
    each = {m: sum(v for k, v in parse.items() if k.startswith(m)) / first["full"] for m in ("shard:", "file:")}
    print(f"Reading every trace once takes {each['shard:']:.1%} of a full run per shard and {each['file:']:.1%} per file. The tables include it, except where tracing is free.")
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
    for m in missed:
        print(f"  {m['verdict']}: {m['sha']} {m['file']} {m['test']} {m['was']} -> {m['now']} missed by {m['ways']}")
    print("\n| Commit | Python files changed | " + " | ".join(WAYS) + " |")
    print("|---|---:|" + "---:|" * len(WAYS))
    for r in replayed:
        picks = selected(r)
        cells = [f"{len(picks[w])}/{len(r['files'])}" for w in WAYS]
        print(f"| {r['sha'][:8]} | {sum(p.endswith('.py') for p in r['changed'])}/{len(r['changed'])} | " + " | ".join(cells) + " |")


if __name__ == "__main__":
    for name in sys.argv[1:] or REPOS:
        summarize(name)
