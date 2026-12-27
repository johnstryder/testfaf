# Is tracing file reads worth building for Python?

Status: measured 2026-12-27 for the plan in [runtime-trace-selection.md](./runtime-trace-selection.md). Script: [`bench/selection`](../../bench/selection/replay.py).

## Answer: drop the plan for Python

| Machine time saved | narwhals | strawberry | marimo |
|---|---:|---:|---:|
| The plan, its own strace | -88.8% | -24.5% | -106.6% |
| The plan, lighter strace | -38.5% | -3.5% | -57.0% |
| The plan, free tracing | 12.8% | 14.3% | 24.9% |
| Looser rules, lighter strace | 0.2% | 56.3% | -13.6% |
| Looser rules, free tracing | 37.3% | 63.6% | 45.8% |
| pytest-testmon | 31.8% | 31.9% | 82.5% |

A minus sign means slower than running every test each time.

- **As written, the plan does not pay.** With its own strace command it was slower than running everything on all three repos. pytest-testmon beat it on all three, even if tracing were free.
- **With today's strace, the looser rules save much only when no Python changed.** They saved 56.3% on strawberry, because 13 of its 20 commits touch no Python. On the commits that do, they saved 11.9% and testmon saved 63.1%.
- **The best evidence against this answer:** on strawberry, the looser rules beat testmon even with today's strace (56.3% against 31.9%). One testmon setting should reverse that, to about 67%, but I tried it on only one of the four commits it affects ([details](#why-tracing-skips-so-little)). With a free tracer, the looser rules would also beat testmon on narwhals. No faster tracer was tested here, and the looser rules are less safe than the plan's.
- **If Python selection is still wanted, try pytest-testmon inside each shard first.** It tracks which code a test ran, not which files it opened. It has its own problems, listed below.

Only commits that touch Python (14, 7 and 14 of 20):

| Machine time saved | narwhals | strawberry | marimo |
|---|---:|---:|---:|
| The plan, its own strace | -104.8% | -42.0% | -129.9% |
| The plan, lighter strace | -50.3% | -18.3% | -74.6% |
| The plan, free tracing | 5.4% | 2.0% | 16.7% |
| Looser rules, lighter strace | -18.6% | 11.9% | -60.7% |
| Looser rules, free tracing | 25.5% | 26.6% | 23.3% |
| pytest-testmon | 10.3% | 63.1% | 78.6% |

This says nothing about other languages. Only Python was measured.

## Results

20 commits in a row per repo, each compared with its parent. 16 shards.

### narwhals

20 commits (14 touch Python), 305 test files, 16849 tests. Full run: 264 s of machine time, 25 s wall on 16 slots.

| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |
|---|---:|---:|---:|---:|---:|---:|
| Shard tracing, as designed | 14.3% | -38.5% | -19.4% | 17/20 | 2/20 | 0 |
| Shard tracing, looser rules | 38.0% | 0.2% | -0.5% | 12/20 | 4/20 | 0 |
| Per-file tracing, as designed | 22.3% | -325.8% | -181.0% | 11/20 | 2/20 | 0 |
| Per-file tracing, looser rules | 42.1% | -215.7% | -112.6% | 8/20 | 4/20 | 0 |
| pytest-testmon | 62.0% | 31.8% | 29.4% | 2/20 | 0/20 | 0 |
| pytest-testmon, full run on any package change | 52.1% | 14.8% | 11.7% | 4/20 | 0/20 | 0 |

### strawberry

20 commits (7 touch Python), 303 test files, 6976 tests. Full run: 422 s of machine time, 37 s wall on 16 slots.

| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |
|---|---:|---:|---:|---:|---:|---:|
| Shard tracing, as designed | 15.6% | -3.5% | -0.0% | 16/20 | 3/20 | 0 |
| Shard tracing, looser rules | 63.9% | 56.3% | 51.5% | 4/20 | 11/20 | 0 |
| Per-file tracing, as designed | 19.5% | -214.1% | -131.8% | 16/20 | 3/20 | 0 |
| Per-file tracing, looser rules | 78.4% | 15.5% | 33.5% | 4/20 | 11/20 | 0 |
| pytest-testmon | 70.2% | 31.9% | 16.5% | 5/20 | 8/20 | 0 |
| pytest-testmon, full run on any package change | 65.2% | 23.9% | 9.7% | 6/20 | 7/20 | 0 |

### marimo

20 commits (14 touch Python), 666 test files, 19278 tests. Full run: 1589 s of machine time, 117 s wall on 16 slots.

| Way | Test files skipped | Machine time saved | Wall time saved | Ran everything | Ran nothing | Real misses |
|---|---:|---:|---:|---:|---:|---:|
| Shard tracing, as designed | 27.2% | -57.0% | -116.8% | 13/20 | 2/20 | 0 |
| Shard tracing, looser rules | 47.5% | -13.6% | -64.1% | 10/20 | 7/20 | 0 |
| Per-file tracing, as designed | 34.7% | -108.4% | -83.7% | 13/20 | 2/20 | 0 |
| Per-file tracing, looser rules | 49.9% | -59.5% | -37.3% | 10/20 | 7/20 | 0 |
| pytest-testmon | 95.2% | 82.5% | 64.0% | 0/20 | 0/20 | 0 |
| pytest-testmon, full run on any package change | 95.2% | 82.5% | 64.0% | 0/20 | 0/20 | 0 |

- **As designed** follows the plan: per-shard traces, and lookups and folder listings count as reads.
- **Looser rules** rerun a test only if a file it really opened changed, or if the installed packages or pytest settings changed. They are less safe: they miss a new file that would change an import, and they ignore any edit to `pyproject.toml` that leaves the packages and pytest settings alone, even for a test that reads that file. They were worked out afterwards from the traces the replay had saved.
- **Full run on any package change** is there because testmon ignores patch upgrades such as `sqlparse` 0.6.0 to 0.6.1.
- **Machine time** adds up all processes. **Wall time** is the wait with 16 slots.
- **Ran everything** counts commits where every test file was picked. The plan's own full-run list caused only 5, 9 and 4 of those 20. On the rest, every shard had read or listed something that changed, or had a new test file.
- **Tracing times are estimates.** A shard is charged that commit's untraced time, multiplied by the shard's own slowdown in a separate pass at the last commit. A single file is charged its traced time in that pass. Reading the trace is added to both.
- **testmon and full-run times were measured** during the replay, except that the stricter testmon row estimates its extra full runs. All wall times are worked out from the single run times, so treat a few percent as no difference.

## Why tracing skips so little

1. **Importing the package opens most of it.** In narwhals and marimo nearly every test file opens the same core modules, so a one-line fix in one of them reruns everything. A better tracer does not help with this. testmon gets past it by looking inside files.
2. **pytest looks at every file in the repo's top folder.** The plan counts a lookup as a read, so in narwhals an edit to only `.pre-commit-config.yaml` (`62c2e3bd`) reran all 305 test files. This one is fixable.
3. **Release commits edit `pyproject.toml`**, which is on the plan's full-run list. Seven of the 20 strawberry commits are releases that change only a version number and notes. The plan reran everything on all seven. testmon reran everything on four of them, because it treats the project's own version as a package upgrade. Adding `-o testmon_ignore_dependencies=strawberry-graphql` avoids that. I tried it by hand on the last release (`9bb680d9`): testmon ran 0 tests in 68 s of machine time, instead of all 6,976 in 806 s. If all four cost about 75 s like that, testmon saves about 67% on strawberry. With a full run on every other package change, that would be about 59%.
4. **Shards share traces.** In marimo, commit `b492c182` needed 1 test file, and its shard ran 41.

One process per test file selects better, but starting Python and importing the package for every file costs more than it saves, except under the looser rules on strawberry.

## What tracing costs

| Repo | Plan's strace command | Lighter strace used here | One traced process per file | testmon's first run |
|---|---:|---:|---:|---:|
| narwhals | +114% | +56% | +412% | +90% |
| strawberry | +41% | +18% | +265% | +84% |
| marimo | +168% | +101% | +189% | +41% |

These are against the same tests untraced, with 32 processes on a 28-core machine. Reading the logs is extra: 3.3%, 2.8% and 9.4% of a full run for shards, and 23.1%, 18.1% and 14.5% for single files. This table leaves it out. The savings tables count it, except in the free tracing rows. It was measured with this script's own reader on the replay's logs, and the plan's strace command writes different logs, so it is only a rough figure for that row. No savings table includes the first run, which has to learn everything.

One trap for anyone using strace 6.8: leaving `mmap` out of the syscall list made it far slower, as if `--seccomp-bpf` were off. Cause not known.

## Problems with testmon

- **It does not see data files.** marimo commit `c0afa9a4` changed `pyproject.toml` and a snapshot that `tests/test_project_dependencies.py` compares with it. testmon skipped that test. The result did not change, but a forgotten snapshot would have slipped through. It needs an extra rule for non-Python files.
- **A big rerun costs more than a plain full run.** It was slower on 5, 5 and 0 of 20 commits, up to twice the time.
- **It saved only 10.3% on narwhals commits that touch Python.**

## Missed tests

One test changed result and was skipped by every way. It is random, so it is not counted as a real miss.

- **The test:** marimo `f55f933e`, `test_print_code_result_matches_actual_transform_ibis` in `tests/_plugins/ui/_impl/dataframes/test_print_code.py`. It is marked as expected to fail. It passed by surprise before the commit and failed as expected (xfail) after it.
- **Why it is random:** it tries random inputs, and the commit changed no Python. Two runs of an earlier commit, `06b000b7`, already gave both results. Once it finds a failing input it saves it, so every later run in that folder is xfail. That includes my three reruns on each side.
- **Everything else:** across the 60 commits, 20 existing tests changed result and 504 were new. All the others were in test files that the commit itself edited.

**This is weak evidence of safety.** Commits on a main branch rarely change a test's result, so there was little to miss. It does not show that any of these ways is safe.

## What was flaky, slow or not measured

- **marimo** has 27 tests that fail on this machine at every commit. Eight runs finished every test and then never exited. Those are charged pytest's own reported time, without the hang.
- **narwhals** has 4 `ibis` tests that fail at every commit.
- **testmon always reruns failing tests**, so those failures count slightly against it.
- **strawberry** has an order bug between its django and channels tests, so they were kept in separate shards. Its benchmarks and type-checker tests were left out.
- marimo's `test_cli` tests (left out in its own CI too) and its network tests were left out.
- marimo has no lockfile, so its packages were fixed once for all 20 commits. No package upgrade was tested there.
- The machine was shared with other jobs. All ways ran mixed together, so they were slowed alike. Small differences mean nothing.
- The replay itself traced with the slow strace list described above, so its own tracing times are not used. That affects speed, not which files a test opens.
- Three tests gave a different result under one way than in the full run of the same commit. None was a missed test, and none was looked into. marimo's `test_non_windows_does_not_change_event_loop_policy` fails in full runs and passes under tracing. In strawberry, `test_returns_errors_and_data[SyncChannelsHttpClient-get]` failed once and `test_subsciption_cancel_finalization_delay[LitestarHttpClient]` was xfail twice under testmon, and both passed in full runs.
- pytest credits 164 marimo tests to a helper file, `tests/_server/mocks.py`, instead of their own files. A reviewer corrected for this and no rounded skip rate changed.
- Merged commits stand in for daily use. An agent checking small edits would change less each time.
- Only Python 3.13, three repos and 60 commits. A repo whose tests import small, separate parts would do better.

The study that raised the doubt ([arXiv 2605.25356](https://arxiv.org/abs/2605.25356)) found safe file-level selection skipped 7.4% of test files and saved 3.1% of time. The plan skipped more here (14% to 27%), but tracing cost more than that saved.

## Run it again

```sh
for r in narwhals strawberry marimo; do
  python3 bench/selection/replay.py setup $r    # clone and install, about 2 minutes
  python3 bench/selection/replay.py run $r      # 40 minutes to 2 hours; stop it only between commits
  python3 bench/selection/replay.py cost $r     # what tracing costs
  python3 bench/selection/replay.py confirm $r  # reruns possible misses 3 times on both sides
done
python3 bench/selection/report.py               # every table here, plus one row per commit
```

If a run is cut off in the middle of a commit, the script refuses to go on, because testmon's data may be ahead. Start over in a new folder by setting `SELBENCH_DIR`. Do the same for a fresh rerun: old checkouts keep saved random-test inputs that can change a result.

It needs Linux, Python 3.11 or newer, git, uv, strace and about 5 GB in `~/testfaf-selbench`. It takes `/tmp/testfaf-heavy.lock` for one commit at a time. The commits are pinned in the script.
