# Head-to-head benchmark: one agent iteration on vuejs/core

Vendors publish only their own speedups. This benchmark runs **the same change on the same repo** through each tool and measures what an agent waits for and what it pays.

| Lane | What runs | Needs an account |
|---|---|---|
| `vitest-full` | `vitest run --project 'unit*'`, the control with no selection | no |
| `vitest-changed` | `vitest run --project 'unit*' --changed` | no |
| `testfaf` | `send_code_diff` (`mode: "affected"`) through testfaf's HTTP API | no |
| `blacksmith-testbox` | Blacksmith Testbox running vitest with `@useblacksmith/vitest` test selection | yes |
| `depot-ci` | Depot CI running the full unit suite (Depot has no test selection) | yes |
| `circleci-smarter` | CircleCI Smarter Testing (test impact analysis), impacted tests only | yes |

```sh
bun run bench:h2h                                  # free lanes, 5 reps, JSON on stdout
bun run bench:h2h --lanes all --reps 5 --out h2h.json
```

The canonical run is `.github/workflows/head-to-head-bench.yml` (`workflow_dispatch`) on a GitHub-hosted `ubuntu-latest` runner.

## Method (version 1)

### Repo and pins (`config.ts`)
- **Repo:** [vuejs/core](https://github.com/vuejs/core) at base `0f8bc94`. It is a real vitest monorepo with about 4,260 unit tests in 185 files across packages. Its cross-package `@vue/*` imports go through a vitest alias, which tests how well each tool reads the import graph.
- **Bench base:** one local commit removes `packages/vue/__tests__/e2e`, the same way for every lane. The e2e projects need a browser build, and testfaf cannot scope a run to a vitest `--project`, so the tree itself is scoped instead.
- **Suite:** the canonical suite is `vitest list --project 'unit*' --filesOnly` at the bench base (185 files). Every lane's "files run" is counted against this list, so a tool that treats helpers as tests gets no credit for skipping them.

### One agent iteration
1. **Warm (untimed).** Each lane reaches the state it would be in after an earlier green run of the base:
   - vitest: one full run, which fills Vite's caches.
   - testfaf: upload, then `run_test` `all`.
   - Blacksmith: a Testbox warmed on the base, plus one full run that seeds the plugin's record.
   - Depot: one run on the base, which fills Depot Cache.
   - CircleCI: the base branch runs everything and records the impact analysis.
2. **Iterate (timed).** A real merged upstream fix is replayed as a diff onto the warm base. The clock runs from handing over the diff until the verdict is back.
3. **Repeat.** 5 repetitions; the median is published and every run's time is kept in `wallMsRuns`.
   - testfaf starts each repetition from an empty data dir. That way a shard cached by the previous repetition's identical diff cannot answer: warm means "the base has run", never "this exact change has run".

### Scenarios
| id | Fix | Why |
|---|---|---|
| `wide` | [`b62a02c`](https://github.com/vuejs/core/commit/b62a02c2e21b93fdc805d6209f8a174f264c1f64) fix(watch) | Fixes `reactivity/src/watch.ts`; the regression test is in `runtime-core`. Wide blast radius: a correct selector still runs about 183 of 185 files, so this row measures raw speed. |
| `leaf` | [`c8a9af5`](https://github.com/vuejs/core/commit/c8a9af5ff7cca1908ccaa19ad31f4779750b4405) fix(compiler-sfc) | compiler-sfc only. Narrow blast radius, so this row measures selection quality. |

Both diffs apply cleanly to the base (`prepare.ts` checks this with `git apply --check`).

### Metrics (per lane × scenario)
- **`wallMs`:** median time from handing over the diff to the verdict, as the agent waits for it. For CI lanes this includes queueing, checkout and install, because that is the cost of the CI model.
- **`testFilesExecuted` / `testFilesSkipped`:** canonical test files that actually executed. A testfaf shard served from cache counts as skipped.
- **`ranRegressionTests`:** whether every spec file the fix adds or changes ran. `false` means the selector would have missed the fix's own test; that row is unsafe, whatever its speed.
- **`costUsd`:** list price × the billed time of the iteration, rounded up to the vendor's billing granularity. Most vendors round to whole minutes, so a sub-minute iteration costs one minute.
- **`computeCostUsd`:** the same price applied to the exact time, without rounding. Use it to compare how cost scales over many iterations.

### Cost model (`pricing.json`, snapshot 2026-12-19)
All lanes are priced for a machine of about 4 vCPU:

| Lane | Machine | $/min | Granularity |
|---|---|---:|---|
| testfaf, vitest | GitHub `ubuntu-latest` (4 vCPU on public repos; priced at the `linux_4_core` list rate) | 0.012 | 1 min |
| Blacksmith Testbox | Ubuntu x64 4 vCPU (Testbox bills at runner prices) | 0.008 | 1 min |
| Depot CI | `depot-ubuntu-24.04-4` ($0.00005/vCPU-s) | 0.012 | 1 s |
| CircleCI | Docker large, 20 credits/min × $0.0006 | 0.012 | 1 min (unverified) |

Not included: plan fees and free allowances (Blacksmith 3,000 min/mo, Depot plan minutes, CircleCI test-atom fees above the plan allowance). Check the prices and bump `snapshotDate` before every published run.

### Fairness rules
- Same base, same diff, same canonical suite and same machine class for every lane.
- Every lane uses its vendor's best documented setup for an agent loop: Blacksmith with its selection plugin, CircleCI with test impact analysis turned on. Depot gets the full suite because it sells no selection.
- testfaf is benchmarked as shipped. Its gaps are filed as issues, never patched around in the harness.

## First local results (not for publishing)

1 repetition on an i7-12700K (20 threads), not the canonical runner. Reported only to show what the harness measures.

| Lane | Scenario | Wall | Files run / skipped | Ran regression tests |
|---|---|---:|---:|:---:|
| vitest-full | wide | 6.9 s | 185 / 0 | ✓ |
| vitest-full | leaf | 6.5 s | 185 / 0 | ✓ |
| vitest-changed | wide | 7.7 s | 183 / 2 | ✓ |
| vitest-changed | leaf | 2.8 s | 19 / 166 | ✓ |
| testfaf | wide | 11.6 s | 185 / 0 | ✓ |
| testfaf | leaf | 11.8 s | 185 / 0 | ✓ |

On vuejs/core today, **testfaf is slower than plain vitest and selects nothing**. These are the causes, each filed as an issue to fix before publishing:
- [#39](https://github.com/johnstryder/testfaf/issues/39): the config-file check matches the stem `index` in the vitest config, so every change falls back to the full suite.
- [#40](https://github.com/johnstryder/testfaf/issues/40): `@vue/*` workspace imports are not traced; they are marked unclear and over-select. This is safe, but slow.
- [#41](https://github.com/johnstryder/testfaf/issues/41): 20 one-worker vitest shards each start Vite and transform the shared graph again (188 s summed against 6.9 s wall for one vitest).
- [#42](https://github.com/johnstryder/testfaf/issues/42): helpers and `*.bench.ts` files are counted as tests (192 against 185).

## Vendor lanes: what you need to provide

The vendor lanes have **not yet been run against live accounts**. Their commands follow each vendor's docs as of 2026-12-19, so expect small fixes on the first run.

Every vendor checks code out from GitHub, so all three share one requirement:

| Secret / env | What |
|---|---|
| `H2H_FORK_SLUG` | `owner/repo` of **your fork of vuejs/core**. The harness force-pushes `h2h/*` branches to it. |
| `H2H_FORK_TOKEN` (CI) or `H2H_FORK_REMOTE` (local) | A token with `contents: write` on the fork. The workflow builds `H2H_FORK_REMOTE` from it; locally, set `H2H_FORK_REMOTE` to any push URL you can use. |

### Blacksmith Testbox
- **Account:** a Blacksmith org with the Blacksmith GitHub app installed on the fork.
- **Secrets:** `BLACKSMITH_API_TOKEN` (from `blacksmith org-token create --label h2h`) and `BLACKSMITH_ORG` (org slug). Optionally `BLACKSMITH_TESTBOX_WORKFLOW` (default `blacksmith-testbox.yml`).
- **One-time setup:** in the fork, on its default branch, run `blacksmith testbox init` and commit the generated `.github/workflows/blacksmith-testbox.yml`. It needs a 4 vCPU runner label, and its setup steps must run `pnpm install`.
- **What the harness does:**
  - Pushes `h2h/blacksmith-base`, which is the bench base plus `@useblacksmith/vitest` registered in `vitest.config.ts`.
  - Warms a Testbox on that branch with `testbox warmup --ref` and seeds the plugin's record.
  - Times `testbox run` with the diff applied locally; Testbox syncs it.
- **Unverified:** whether the plugin's record survives inside a Testbox job. If the plugin ran every test, the row's note says so.

### Depot CI
- **Account:** a Depot org with the **Depot Code Access** GitHub app on the fork.
- **Secrets:** `DEPOT_TOKEN` (org API token) and, optionally, `DEPOT_ORG_ID`.
- **What the harness does:**
  - Pushes `h2h/depot-base` with `.depot/workflows/h2h.yml` (from `overlay/depot`).
  - Times `depot ci run` (which uploads the uncommitted diff) through `depot ci status --wait`, then reads `H2H_RESULT` from `depot ci logs`.
  - Billed time is the wall time, an upper bound, until the job duration is read from Depot's API.

### CircleCI Smarter Testing
- **Account:** a CircleCI org following the fork, on a plan with Smarter Testing (Free, Performance or Scale).
- **Secrets:** `CIRCLECI_TOKEN` (personal API token).
- **One-time setup:**
  1. In a checkout of the bench base, run `circleci testsuite generate "ci tests"`.
  2. Set `options: test-impact-analysis: true`, and set the run command to vitest with a JUnit reporter writing to `test-reports/`.
  3. Save the result as `bench/head-to-head/overlay/circleci/.circleci/test-suites.yml`.
  4. Check it with `circleci testsuite doctor "ci tests"`.
- **What the harness does:**
  - Pushes `h2h/circleci-base`, which runs and analyses everything.
  - Each iteration pushes a throwaway `h2h/circleci-<scenario>-<rep>-<ts>` branch.
  - Wall time runs from the push to the job's `stopped_at`; billed time is the job duration. Files come from `/project/.../<job>/tests`.

## Publishing

The harness writes a `{ "suite": "head-to-head", entries: [...] }` payload. Publish it from testfaf-web, which owns hosted publishing; this repo never talks to testfaf.dev:

```sh
TESTFAF_BENCH_TOKEN=... bun run benchmarks:publish --file h2h.json
```

testfaf-web stores the latest row per `lane:scenario` id and serves it with the live benchmarks snapshot.
