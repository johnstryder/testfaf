# Is tracing file reads worth building for Python?

Status: measured 2026-12-27 for the plan in [runtime-trace-selection.md](./runtime-trace-selection.md). Script: [`bench/selection`](../../bench/selection/replay.py).

## Answer: drop the plan for Python

- **As designed, tracing does not pay.** With the plan's own strace command, test runs used 86% more machine time than running everything on narwhals, 20% more on strawberry and 98% more on marimo. A lighter strace command only got strawberry to break-even (1% saved).
- **Even free tracing would leave the plan far behind testmon.** At zero cost it would save 13%, 14% and 25%.
- **pytest-testmon beat the plan on all three repos.** It saved 32%, 32% and 82% of machine time. It tracks which code a test ran, not which files it opened.
- **One result goes the other way.** With looser rules than the plan's, shard tracing saved 58% on strawberry, more than testmon. The same rules saved 3% on narwhals and lost 6% on marimo, and they are less safe.
- If Python selection is still wanted, try pytest-testmon inside each shard first. That is different work from the plan's PRs 3 to 5.

This says nothing about other languages. Only Python was measured.

## Results

20 commits in a row per repo, each compared with its parent. 16 shards. A minus sign means slower than running everything.

### narwhals

20 commits (14 touch Python), 305 test files, 16849 tests. Full run: 264 s of machine time, 25 s wall on 16 slots.

| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |
|---|---:|---:|---:|---:|---:|---:|
| Shard tracing, as designed | 14.3% | -35.0% | -33.2% | 17/20 | 2/20 | 0 |
| Shard tracing, best case | 38.0% | 2.8% | -8.6% | 12/20 | 4/20 | 0 |
| Per-file tracing, as designed | 22.3% | -308.8% | -169.7% | 11/20 | 2/20 | 0 |
| Per-file tracing, best case | 42.1% | -203.1% | -104.0% | 8/20 | 4/20 | 0 |
| pytest-testmon | 62.0% | 31.8% | 29.4% | 2/20 | 0/20 | 0 |
| pytest-testmon, full run on any package change | 52.1% | 14.8% | 11.7% | 4/20 | 0/20 | 0 |

### strawberry

20 commits (7 touch Python), 303 test files, 6976 tests. Full run: 422 s of machine time, 37 s wall on 16 slots.

| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |
|---|---:|---:|---:|---:|---:|---:|
| Shard tracing, as designed | 15.6% | 1.3% | -0.8% | 16/20 | 3/20 | 0 |
| Shard tracing, best case | 63.9% | 58.1% | 49.1% | 4/20 | 11/20 | 0 |
| Per-file tracing, as designed | 19.5% | -205.6% | -124.3% | 16/20 | 3/20 | 0 |
| Per-file tracing, best case | 78.4% | 17.8% | 35.4% | 4/20 | 11/20 | 0 |
| pytest-testmon | 70.2% | 31.9% | 16.5% | 5/20 | 8/20 | 0 |
| pytest-testmon, full run on any package change | 65.2% | 23.9% | 9.7% | 6/20 | 7/20 | 0 |

### marimo

20 commits (14 touch Python), 666 test files, 19278 tests. Full run: 1589 s of machine time, 117 s wall on 16 slots.

| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |
|---|---:|---:|---:|---:|---:|---:|
| Shard tracing, as designed | 27.2% | -47.1% | -76.8% | 13/20 | 2/20 | 0 |
| Shard tracing, best case | 47.5% | -6.2% | -27.9% | 10/20 | 7/20 | 0 |
| Per-file tracing, as designed | 34.7% | -97.7% | -74.6% | 13/20 | 2/20 | 0 |
| Per-file tracing, best case | 49.9% | -51.3% | -30.3% | 10/20 | 7/20 | 0 |
| pytest-testmon | 95.2% | 82.5% | 64.0% | 0/20 | 0/20 | 0 |
| pytest-testmon, full run on any package change | 95.2% | 82.5% | 64.0% | 0/20 | 0/20 | 0 |

- **As designed** follows the plan: per-shard traces, and lookups and folder listings count as reads.
- **Best case** is the most any file-level trace could skip. A test reruns only if a file it really opened changed, or if the installed packages or pytest settings changed. It is less safe than the design, because it ignores new files that would change an import.
- **Full run on any package change** is there because testmon ignores patch upgrades such as `sqlparse` 0.6.0 to 0.6.1.
- **Machine time** adds up all processes. **Wall time** is the wait with 16 slots.

## Why tracing skips so little

1. **Importing the package opens most of it.** In narwhals and marimo nearly every test file opens the same core modules, so a one-line fix in one of them reruns everything. A better tracer does not help with this. testmon gets past it by looking inside files. It matters less in strawberry, where most commits touched no Python.
2. **pytest looks at every file in the repo's top folder.** The plan counts a lookup as a read, so an edit to `CONTRIBUTING.md` or `AGENTS.md` reran all of narwhals. This one is fixable.
3. **Release commits edit `pyproject.toml`**, which is on the plan's full-run list. Seven of the 20 strawberry commits are releases that change only a version number and notes, and the plan reran everything each time. testmon ignored the three patch releases but reran everything on the four minor ones, which is why it saved less there. The looser rules skip all seven.
4. **Shards share traces.** In marimo, commit `b492c182` needed 1 test file, and its shard ran 41.

One process per test file selects better, but starting Python and importing the package for every file costs more than it saves, except under the looser rules on strawberry (18% saved).

## What tracing costs

| Repo | Plan's strace command | Lighter strace used here | One traced process per file | testmon's first run |
|---|---:|---:|---:|---:|
| narwhals | +114% | +55% | +407% | +90% |
| strawberry | +40% | +15% | +268% | +84% |
| marimo | +164% | +96% | +188% | +41% |

These are against the same tests untraced, with 32 processes on a 28-core machine. On a quieter machine the plan's command cost less on some narwhals shards (+36% on four of them).

One trap for anyone using strace 6.8: leaving `mmap` out of the syscall list made it far slower, as if `--seccomp-bpf` were off. Cause not known.

## Missed tests

No way skipped a test whose result really changed.

- Across the 60 commits, 20 existing tests changed result and 504 tests were new. All but one were in test files that the commit itself edited.
- The one exception was skipped by every way: marimo `f55f933e`, `test_print_code_result_matches_actual_transform_ibis` in `tests/_plugins/ui/_impl/dataframes/test_print_code.py`, passed before and an expected failure (xfail) after. It uses random inputs and the commit changed no Python. Three reruns on each side gave the same result, so it is not counted as a real miss.

**This is weak evidence of safety.** Commits on a main branch rarely change a test's result, so there was little to miss. It does not show that any of these ways is safe.

## What was flaky, slow or not measured

- **marimo** has 27 tests that fail on this machine at every commit. Eight runs finished every test and then never exited. Those are charged pytest's own reported time, without the hang.
- **narwhals** has 4 `ibis` tests that fail at every commit.
- **testmon always reruns failing tests**, so those failures count slightly against it.
- **strawberry** has an order bug between its django and channels tests, so they were kept in separate shards. Its benchmarks and type-checker tests were left out.
- marimo's `test_cli` tests (left out in its own CI too) and its network tests were left out.
- marimo has no lockfile, so its packages were fixed once for all 20 commits. No package upgrade was tested there.
- The machine was shared with other jobs. All ways ran mixed together, so they were slowed alike. Small differences mean nothing.
- Tracing times come from a separate pass at the last commit, not from the replay. The replay used the slow strace list described above. That affects speed, not which files a test opens.
- Reading the strace logs is not included. It would make tracing slower still.
- Only Python 3.13, three repos and 60 commits. A repo whose tests import small, separate parts would do better.

The study that raised the doubt ([arXiv 2605.25356](https://arxiv.org/abs/2605.25356)) found safe file-level selection skipped 7.4% of test files and saved 3.1% of time. The plan skipped more here (14% to 27%), but tracing cost about as much as it saved, or more.

## Run it again

```sh
for r in narwhals strawberry marimo; do
  python3 bench/selection/replay.py setup $r    # clone and install, about 2 minutes
  python3 bench/selection/replay.py run $r      # 40 minutes to 2 hours; stops and resumes safely
  python3 bench/selection/replay.py cost $r     # what tracing costs
  python3 bench/selection/replay.py confirm $r  # reruns possible misses 3 times on both sides
done
python3 bench/selection/report.py               # every table here, plus one row per commit
```

It needs Linux, git, uv, strace and about 5 GB in `~/testfaf-selbench`. It takes `/tmp/testfaf-heavy.lock` for one commit at a time. The commits are pinned in the script.
