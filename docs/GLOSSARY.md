# testfaf glossary

Every term testfaf uses, what it means, and whether it exists yet.

- **main**: in the code on `main` (as of PR #13 and the Cloudflare commits, 2026-12-18).
- **#13**: on `main`, new in PR #13 (the stack of #3–#12).
- **#31**: new in PR #31 (shard timings and LPT balancing, the first slice of shard-balancing.md).
- **#32**: new in PR #32 (e2e-selection first slice).
- **proposed**: only in a design doc under `docs/explore/`. No code yet.
- **#30**: on the `feat/fail-before-pass-after` branch: the first slice of fail-before / pass-after (bun only).

Citations name a symbol and its file, not a line number, so they survive edits.

---

## 1. Core model

| Term | Status | Meaning |
|---|---|---|
| **workspace** (`workspaceId`, `ws_…`) | main | One uploaded project. Holds a chain of revisions. Made by `upload_test`, deleted by `deleteWorkspace` or the workspace GC. For now, one workspace is also one **session** (see §9). |
| **revision** (`revisionId`) | main | A full, immutable directory snapshot of the workspace at one point. Every edit forks a new revision from a parent (`parentRevisionId`); the base is never touched. Built as a hardlink/reflink clone (`cloneDirFast`, `snapshot-store.ts`). |
| **root revision** | main | The revision made by the upload. Its `changedFiles` is empty. |
| **latest** (`latestRevisionId`) | main | The newest revision of a workspace. Every new revision becomes latest, except a fail-before **overlay** (#30). |
| **`snapshotHash`** | main / #13 | Hash of everything a test can see in a revision: every file, whether it is executable, and where in-project links point (`computeSnapshotHash`, `fingerprint.ts`). |
| **`linkedFingerprint`** / `linked` | #13 | Hash of what a revision only *links* to, such as `node_modules`, using sizes and times, not contents. Read before every run because installed packages can change after upload. `null` means something was unreadable, and then no cached result may answer (`fingerprint.ts`). Tool caches such as `.vite`, `.pytest_cache` and `Testing` are ignored. |
| **`detected`** | main | What the detector found on upload: the runner, the test files (`detected.testFiles`) and, in polyglot repos, `suites[]`. Since #15, `all` and `affected` run **every** detected suite, not just the primary. |
| **runner** (`RunnerKind`) | main | `bun`, `vitest`, `playwright`, `cypress`, `maestro`, `jest`, `node-test`, `rstest`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`, `gradle`, `maven`, `ctest`, `gtest`, `zig-test`, `dotnet-test`, `tunit`, `rspec`, `minitest`, `phpunit`, `pest`, `mojo`, `dart-test`, `flutter-test`, `gleam`, `odin-test`, `deno`, `exunit`, `roc-test`, `moonbit`, `swift-test`, `lean`, `blood-test`, `rattle`. Since #5, a runner you choose is kept by later edits. |

## 2. Tools and entry points

| Term | Status | Meaning |
|---|---|---|
| **`upload_test`** | main / #31 | Snapshots a repo (`sourceDir`, inline `files` or `gitUrl`), detects the runner and returns a `workspaceId`. Since #31 it takes an optional `repo` and returns the `repoId` (§8). |
| **`modify_test`** | main | Applies `files`, `deletePaths` or a unified `patch` to a revision, which creates a new revision. Returns `changedFiles`, `deletedFiles` and `parentRevisionId`. |
| **`run_test`** | main | Runs tests on a revision in shards. Returns a `RunTestResponse` with `ok`, counts, shards, `wallTimeMs` and `summedShardMs`. |
| **`send_code_diff`** | #13 | `modify_test` + `run_test` in one call. Takes a unified `diff`, an optional `baseRevisionId` and `mode` (`affected` by default, or `all`). Returns the new `revisionId`, `applyMs`, `ok` (= `run.ok`) and the full `run`. MCP tool and `POST /v0/send_code_diff`. |
| **`mutate_diff`** | #44 | Diff-scoped mutation testing for JS/TS. Mutates the lines changed from `againstRevisionId` (default: the parent) to `revisionId`, runs every suite whole against each mutant in worker-slot forks of the revision, and returns `score`, counts, and `hunks[]` with `survivors[]`. `ok` is false only for a failing baseline or a score below the optional `minScore`. MCP tool and `POST /v0/mutate_diff`. |
| **mutant** / **survivor** | #44 | A copy of the revision with one token-level change on a changed line. `killed` (some suite failed), `timeout` (counted as killed) or `survived` (every suite passed: the tests miss this change). Candidates that do not parse (`droppedInvalid`) or emit the same JS as the original or as another mutant (`droppedEquivalent`, e.g. a change in a type annotation) never run. |
| **worker slot** | #44 | One `cloneDirFast` fork of the revision per concurrent mutant. A slot swaps the mutated file in, runs the suites, and links the original back, so N mutants cost `slots` forks, not N. |
| **`testfaf ci`** | #13 (#9/#11) | CLI command (`runRemoteCi`, `src/ci.ts`). Collects the working tree (limits: 2 MiB per file, 15 MiB total, 20k files), uploads it to a remote testfaf, runs, prints the result and cleans up the workspace unless `keepWorkspace`. |
| **GitHub Action** (`action.yml`) | #13 | Wraps `testfaf ci`. Writes a job summary (`formatGithubSummary`), error annotations (`formatGithubAnnotations`) and outputs (`emitGithubActionsOutputs`). The token is passed by env, and test output cannot issue Actions commands. |
| **oracle** (`oracles/*.oracle.ts`) | #13 | An executable spec. It states numbered **LAWs** (e.g. cache LAW 1, "no stale result"), runs the real server against the real tests and checks the laws. Each oracle names its authority (you, with a date). Oracles exist for `affected`, `cache`, `cpp`, `edits`, `no-tests`, `weakening` (findings are advisory; the trajectory is reported exactly when it happened), and (#30) `fail-before`. |

## 3. Run modes and selection

| Term | Status | Meaning |
|---|---|---|
| **`mode: "all"`** | main | Run every detected test. This is the final gate. |
| **`mode: "affected"`** | main / #13 / #32 | Run only the tests a change can break. Since #13, "the change" is everything changed **since the last green run** for that runner (`changesSinceGreen`), not just the last edit. The import graph only narrows the selection for `bun`, `vitest`, `jest`, `node-test` and `rstest` (`GRAPH_RUNNERS`). Every other runner (Playwright, pytest, Go, …) runs all its tests. It also runs everything when a lockfile or config changes (`GLOBAL_INVALIDATORS`, `LOADED_BY_RUNNER`), when a changed file is gone, or when a changed file reaches no test. Since #32 it also runs every **boundary test** when any non-test file changed, and every test that escaped a selection since the last green run (`escapedSinceGreen`). |
| **`mode: "files"`** | main | Run the files you name. It never proves green. |
| **`filter`** | main | Test-name substring or regex passed to the runner. A filtered run never proves green. |
| **green / `provesGreen` / `markGreen`** | #13 | A revision is green for a runner only after an **unfiltered, non-`files`** run in which tests really ran and all passed. `markGreen` records that, and `affected` builds on it. |
| **un-mark green** / `unmarkGreen` | #32 | A failed unfiltered `mode: "all"` run deletes the revision's `green_runs` row for that runner, so `affected` stops building on a revision that is really red. |
| **`ok`** | main / #13 | True only when the selected tests **ran** and all passed. A run where no test ran is not green (#8). |
| **`matchedNoTests`** | #13 | Spots a runner that stopped because the name filter matched nothing. That counts as zero tests, not a failure (`detector.ts`). |
| **DependencyGraph** / **import closure** | main / #13 | The JS/TS import graph `affected` uses (`graph.ts`). A test runs unless the graph shows the change cannot reach it. An import it can't resolve (path alias, bare or dynamic) marks the importer **unclear**, and unclear tests always run. `collectShardClosure` gives a shard's files plus everything they import. |
| **`green_runs`** | #13 | Table of (revision, workspace, runner) rows proven green. `changesSinceGreen` unions the changes back to the last one. It holds no timings. |

## 4. Shards and the result cache

| Term | Status | Meaning |
|---|---|---|
| **shard** | main | One runner invocation over a subset of the selected test files. All shards run at once. |
| **`partitionIntoShards`** | #31 | Splits files with the **frozen split** of their `repoId` + runner + shard count, and repacks with **LPT** from `file_durations` only when the frozen split leaves a shard empty, or idles more than 20% of shard time (`REPACK_IDLE_SHARE`, i.e. `maxOverMean > 1.25`) and LPT would finish sooner. Never when every frozen shard is already cached. The planning is `planShards` (`shard-balance.ts`). *(On main it dealt files round-robin in detector order.)* |
| **frozen split** / **`shard_layouts`** | #31 | The shard index each file had last time, per `repoId` + runner + shard count. Files keep it, new files join the least-loaded shard, so reruns keep their cache keys. |
| **`file_durations`** | #31 | LPT input: a moving average (EMA, α = 0.3) of each file's duration per `repoId` + runner + file, from the runner's own per-file times (`parseFileTimings`: `bun`, `vitest`, `go-test`). Not a run history. Filtered and timed-out shards and cache hits add nothing. Kept when a workspace is deleted. |
| **duration bucketing** | #31 | LPT weighs each file by its duration rounded to a power of two (`bucketMs`), so small drift between runs does not reshuffle shards. A file with no estimate weighs the median of those that have one. |
| **shard count** | main | `min(req.shards ?? maxConcurrency, maxConcurrency, selected tests)`. `maxConcurrency` defaults to the **local** CPU count, even for remote backends. `cargo-test`, `roc-test`, `zig-test`, `ctest`, `gtest`, `gleam` and `flutter-test` always get 1 shard, and so does `minitest` in a Rails app, whose tests share one database (`supportsShardingFor`), and `rstest` before 0.12 or when its settings do not show which files are tests (`WHOLE_PROJECT`); ctest and flutter run `-j` inside it. `maestro` gets 1 when `config.yaml` sets an `executionOrder`. |
| **splits itself** / **`partition`** | #13 | `cargo-nextest` gets the full file list in every shard and splits it itself (`--partition count:i/N`). `partition` (`"i/N"`) goes into the cache key so the shards no longer collide (this was the nextest cache bug). |
| **cache key** (`computeKey`, `cache.ts`) | #13 / #30 / #32 | sha256 of `{v:4, snapshotHash, linked, runner, sorted files, filter, isolation, allFiles, partition}`, plus `externalRef` for a shard holding a boundary test (#32), and `runnerRevision` for a runner whose earlier passes can't be trusted (`phpunit`, `pest`, `rstest`). Any change to a shard's file set is a cache miss. |
| **`externalRef`** | #32 | Optional `run_test` / `send_code_diff` field (`--external-ref` on `testfaf ci`): a version of whatever outside the workspace the boundary tests reach, such as the app's commit SHA. A shard holding a boundary test skips the cache without it, and keys on it with it. |
| **`allFiles`** | #13 | False when the caller picked only some files. Some runners run fewer tests then, so it is part of the key. |
| **`ShardResult.tests`** | #30 | Each test case of a shard (`id`, `file`, `name`, `status`, failure `kind`, `message` ≤300 chars, `line`), read from the runner's JUnit report (`parseJunit`, `test-report.ts`). bun, vitest (`--reporter=junit`, beside the default reporter) and pytest (`-o junit_family=xunit1 --junitxml`, for each test's file and line; the class is kept in the name, e.g. `tests/test_x.py::TestGroup > test_inner`): each shard command writes the report to a temp file and prints it after the runner's own output, and the report is taken off `stdout`. rstest prints its report to stdout itself (`--reporter=junit`). A file that fails to load has no test cases, except that bun 1.5+ gives it one failed case named `(unhandled error)`, which fail-before ignores. Fail-before still judges bun only (`FAIL_BEFORE_RUNNERS`). |
| **`failedTests`** | this branch | Ids of the failed tests on `run_test` and each `suites[]` entry, at most 200 (`failedTestsOf`, `test-report.ts`). Absent when the list would be incomplete: a failing shard with no `tests` (a timeout, a report cut off by the 128 KiB output limit, or a runner that does not report them). `[]` means every test that ran is known and none failed. |
| **`shard_cache`** | main | The only table of shard results: one row per cache key, overwritten (`INSERT OR REPLACE`). It holds **no history**. |
| **only passes are cached** | #13 | Failed or timed-out shards are never cached, so a flaky failure can clear on the next run (cache oracle LAW 3). Since #32, a boundary test's pass is cached only under an `externalRef`. |
| **exit 124** | main | The timeout convention. A timed-out shard reports exit code 124 and `timedOut: true`. |
| **128 KiB truncation** | main | Shard stdout and stderr are each cut at 128 KiB (`MAX_OUTPUT_BYTES`, `backend.ts`). |
| **`durationMs`** | main | One number per shard whose meaning differs by backend: spawn→exit for process; `max(guest, host)` for Firecracker, which excludes snapshot restore; and Worker-side time for Cloudflare, which excludes the ~150 ms network round trip. It is set to 0 on a cache hit, and since #31 `cachedFromMs` holds the original. For timing that means the same on every backend, use the phases (§8). |
| **nested fan-out** | main | N shards × M workers inside each runner. vitest (`--maxWorkers=1`), rstest (`--pool.maxWorkers=1`) and jest (`--runInBand`) are capped. odin-test gets `jobs / shards` test threads (`ODIN_TEST_THREADS`); its compiler is not capped. Playwright, go-test (`-p`) and nextest (`test-threads`) are not. |

## 5. Isolation modes (`IsolationMode`)

| Term | Status | Meaning |
|---|---|---|
| **`process`** | main | Runs directly on the immutable revision directory, with a per-shard `TMPDIR`. The fastest mode, with no real isolation. |
| **`namespace`** | main | `unshare --user --map-root-user --pid --mount-proc` on a scratch **ephemeral overlay** (a hardlink clone in `dataDir/shards`, on the same filesystem so no file is copied whole). |
| **`firecracker`** | main | A KVM microVM restored from a snapshot. Needs `/dev/kvm`, the `firecracker` binary, `vmlinux` and `rootfs.ext4`. Files reach the guest over **vsock**. |
| **`cloudflare`** | main | The shard runs in a Cloudflare Container through the Worker in `deploy/cloudflare` (§6). |

## 6. Cloudflare deployment (`deploy/cloudflare/worker.ts`)

| Term | Status | Meaning |
|---|---|---|
| **Worker** | main | HTTP front door: `GET /health`, `POST /v0/exec` (one shard), `POST /v0/bench` + `GET /v0/bench/:runId` (the 11-language bench in one container). Bearer auth via `SANDBOX_TOKEN`. |
| **`Sandbox` Durable Object** | main | One per container. Owns the container's lifecycle and runs shards in it. |
| **slot** / **pool id** | main | `shardIndex` is sent as `slot`, and the Durable Object name `pool-<image>-<instance>-<slot>` pins each shard to the **same warm container** every run. With no slot, a one-off `shard-<id>` is used. |
| **instance** (`TESTFAF_CF_INSTANCE`) | main | Container size: `lite`, `basic`, `standard-1`…`4`. The default is `standard-2`, which the config comment describes as 1 vCPU. The Worker's own default is `standard-4`. |
| **image** (`TESTFAF_CF_IMAGE`) | main | `sandbox` (every toolchain, ~4 GB, ~45 s cold start for 16 containers) or `bun` (Bun only, 241 MB, ~9 s). |
| **`runShard`** / **one exec per shard** | main | Files arrive as a tab-separated base64 **stdin manifest**, and one `bash -c` unpacks them and `exec timeout`s the test command. This replaced several round trips: ~1.1 s of overhead became ~15–90 ms. |
| **`ensureRunning`** | main | Starts the container if it is stopped, with the chosen image and instance. |
| **inactivity timeout** | main | 20 min. It is per Durable Object instance and not inherited, so it is **re-armed in the constructor** whenever the object wakes, or a warm container gets stopped. |
| **nested KVM** | main | Cloudflare Containers currently expose `/dev/kvm`, so Firecracker can run inside them (sweet spot: 1 VM per vCPU, so 4 VMs on 4 vCPU). Cloudflare **does not document this** and could remove it. Nothing in `deploy/cloudflare/` depends on it: `/v0/exec` shards and `/v0/bench` run as plain container execs. Only a manual Firecracker run inside the `sandbox` image (which ships the rootfs) needs it. |

## 7. Benchmark vocabulary (`BENCHMARKS.md`)

| Term | Meaning |
|---|---|
| **1-shard baseline / serial** | The same suite run in one shard. The speedup is serial ÷ sharded. |
| **warm cache** | A rerun answered entirely from `shard_cache` (~0–3 ms). |
| **cold start** | Time to boot containers or VMs before any test runs. |
| **fixture blind spot** | Every bench test sleeps 150 ms and files = shards, so imbalance can't show up. |

## 8. Proposed terms (`docs/explore/`)

Names below are the agreed canonical ones (decided 2026-12-18). Where a doc once used another name, the old name is listed so you recognise it.

### Shared by several docs

| Term | Doc(s) | Meaning |
|---|---|---|
| **`runs`** | all | **Shipped in #20.** Append-only table, one row per suite per `run_test`: run, runner, workspace, revision, `snapshot_hash`, mode, isolation, filtered, `ok`, `coverage`, `reason`, selected tests and counts, and (since #32) `escaped_json`, the files that escaped. No account column. The prerequisite for almost every proposal. |
| **`shard_runs`** | all | One row per shard per run: files, cached, `savedMs`, `timedOut`, `durationMs` and phase timestamps. *(Was `run_shards` in agent-loop-telemetry and `shard_outcomes` in flake-quarantine.)* |
| **`repoId`** | shard-balancing, flake-quarantine | **Shipped in #31** (column `workspaces.repo_id`, `repoIdFor`; the gitUrl is normalized to `host/path` without credentials). Stable identity across uploads: the **explicit `repo` field on `upload_test`, else the normalized `gitUrl`, else the upload `name`**. It keys duration and flake history so they outlive workspace GC. |
| **actor** | fail-before, flake-quarantine | Who made a request, **derived from the bearer token**. Each token has a name and a role: `agent` (`TESTFAF_API_TOKEN`) or `admin` (`TESTFAF_ADMIN_TOKEN`). "A human" means an admin token. The engine has no accounts; testfaf-web maps its tokens to accounts on its side. |
| **session** | telemetry (testfaf-web) | One workspace by default, or an optional `sessionId` on `run_test` / `modify_test`. |

### Agent-loop telemetry (moved to testfaf-web in #19; the engine only emits `runs`)

| Term | Meaning |
|---|---|
| **identical-revision rerun** | `run_test` called again on a revision that has already run. Wasted work. |
| **iterations to green** | Runs from the first red to the first green within a session. |
| **`loop` block** | Proposed `run_test` response field summarising the session so far. |
| **`/v0/telemetry/*`** | Proposed JSON history routes on the existing server. Dashboards built on them live in testfaf-web, not in this repo (there is no `/dashboard` page). |

### e2e-selection.md

| Term | Meaning |
|---|---|
| **HTTP-boundary gap** | E2E and live-server tests reach the app over the network, not imports, so the import graph can't link them. Since #13 it is much smaller: Playwright, pytest and Go run in full under `affected`. What remained, a JS unit-runner test that hits HTTP where the graph sees no import path, is closed in #32 by boundary tests, except for network use the scan can't see (use `@testfaf-boundary`). |
| **`selection` block** | **Shipped in #14:** `{coverage, reason}` on every run. `uncoveredChangedFiles` was dropped: since #13 a changed file that reaches no test forces a full run, so the list would always be empty. |
| **`suites[]`** | **Shipped in #15.** Nested `RunTestResponse` field, one entry per detected suite, each with its own selection and result. A suite whose files an earlier suite owns is left out. |
| **`selection.coverage`** | **Shipped in #14:** `full`, `graph`, `unchanged` (nothing changed since the last green run) or `files`. `mapped` would arrive with the config map. *(Was called "verdict".)* |
| **boundary suite** | A suite marked as crossing a process or network boundary (Playwright, or one the user flags). Shipped per test file instead: see **boundary test**. |
| **boundary test** | **Shipped in #32** (`DependencyGraph.boundaryTests`). A test that may reach the code over a process or network boundary: every Playwright or Cypress test; a JS/TS test that uses the network itself or through a helper only tests use; a pytest test that imports an HTTP client or sits under a `conftest.py` that does; or one marked `@testfaf-boundary`. Runs under `affected` whenever a non-test file changed; its pass is cached only under an `externalRef`. |
| **`@testfaf-boundary`** | **Shipped in #32.** A comment that marks a test (or a JS helper its tests import) as a boundary test, for network use the scan can't see. |
| **`boundary-blind`** | A boundary suite with 0 graph hits while non-test source changed. **It can't occur since #13**, because Playwright, pytest and Go are not graph runners and always run in full. So no opt-out flag exists. |
| **config map** (option B) | Hand-written rules mapping source globs to specs. An unmapped file means run all. |
| **route extraction** (option C) | Match URLs in specs to server route handlers, then use the handler's import closure. |
| **escaped regression** / **`suites[].escape`** | A failure that `affected` skipped and a later `all` run on the **same revision** caught. **Shipped in #20.** Since #32 the files are kept in `runs.escaped_json`, and `affected` selects them again until a run is green. |
| **`externalRef`** | **Shipped in #32**; see §4. |
| **un-mark green** | **Shipped in #32**; see §3. |

### fail-before-pass-after.md

**Shipped in #30 for bun** (rows marked *proposed* are not yet).

| Term | Meaning |
|---|---|
| **fail-before / pass-after** | Prove a new regression test guards the fix: it must pass **after** and fail **before**. |
| **before / after** | *after* is the revision being run. *before* is the build without the fix: the closest **strict ancestor** that is green for the runner (`beforeRevision`, `snapshot-store.ts`), with the upload root as fallback. A strict ancestor, so a second `run_test` of an already green revision keeps the same *before*. *(proposed: `againstRevisionId` to override it.)* |
| **`testDelta` / `srcDelta`** | Changed files from *before* to *after* that are tests or test-support files (detected test files, `conftest.py`, files under `test/`, `tests/`, `__tests__/`, `fixtures/`, `testdata/` and the like, `test-utils.*`-style helpers) / the rest. Snapshot files are in neither and never copied (`splitDelta`, `fail-before.ts`). An empty `srcDelta` gives `skipped: "no_source_change"`. |
| **overlay** / **`forkOverlay`** | A *synthetic* revision: *before*'s source plus *after*'s `testDelta`. It never becomes `latest`, is not counted in `revisionCount`, and is reused for the same (*before*, *after*, runner) via the `overlays` table. |
| **test verdict** | `fails_correctly` (fails before on an assertion), `passes_on_both` (doesn't guard the change), `fails_wrong_reason` (a crash, `TypeError` or timeout), `errors_on_before` (won't load, missing symbol, skipped, or a snapshot-only failure, so no conclusion), `fails_after`, `flaky_on_before` (failed on before, passed on the one rerun). With `confidence` (`fails_correctly` is `medium` when the test's import closure reaches a `srcDelta` file, else `low`) and a `reason`. Analytics labels only: never affects `ok`. This is the only place "verdict" is used (`classifyTest`, `fail-before.ts`). *(proposed: signal 2, the failing assertion's place in the added hunk.)* |
| **`expect`** | *Proposed.* Optional hint of the failure message the test should produce. The strongest signal. |
| **`failBefore`** | Optional block on `run_test`, on each `suites[]` entry and, for the primary suite, at the top: `before`, `overlayRevisionId`, `testDelta`, `srcDelta`, `tests[]`, and `skipped` (`no_source_change`, `unsupported_runner`, `before_run_failed`) when nothing was judged. Computed automatically when a run selects a `testDelta` test file. Replaces the dropped `verify_tests` tool idea. |
| **`fail_before_memo`** | Table of *before*-side results per (*before* `snapshotHash`, overlay `snapshotHash`, runner, `linked`, filter, files), so asking again does not rerun the old build. `noCache` skips reading it. It holds no history of verdicts. |
| **diff-scoped mutation** | Mutate only `srcDelta` lines and check the tests catch it. Shipped as `mutate_diff` (#44, JS/TS first); it diffs against the parent revision by default, not the last green one. |

### flake-quarantine.md

| Term | Meaning |
|---|---|
| **`flakeStatus`** | **Shard level shipped in #27, `order_dependent` in #58:** `shards[].flakeStatus` is `failed` (red on every attempt), `flaky` (red, then green on a rerun; still `ok: false`), `order_dependent` (confirmed red with shard-mates, then green when each failing file ran alone; still `ok: false`) or `timeout` (not rerun), set on every failing shard (`FlakeStatus`, `schema.ts`). Proposed per failure: `regression` (passed on the parent), `failed` (no baseline), `known_flake`, `new_flake`, `order_dependent`, `timeout`, `infra`. *(Was called "verdict".)* |
| **doubtful red** / **auto-rerun** | **Shipped in #27.** A failing shard is rerun as-is up to `FLAKE_RERUNS` (2) times, stopping at the first pass, only when in doubt (D2): a file in it has flake history, or the parent revision is green and the file did not change in this revision. Other reds report at once. |
| **`attempts`** | **Shipped in #27, alone reruns in #58.** Each execution of a failing shard in order: `pass`, `fail`, `timeout`, `pass(alone)`, `fail(alone)`, `timeout(alone)`, e.g. `["fail","pass"]` or `["fail","pass(alone)"]`. `durationMs` sums them. |
| **`shardPeersHash`** | **Shipped in #58.** SHA-256 of the shard's sorted file list (`shardPeersHash`, `orchestrator.ts`), recorded on `ShardResult` so a later bisection can identify which peer set caused an `order_dependent` failure. |
| **`flaky_files`** | **Shipped in #27.** Flake history, file-level: (`repoId`, runner, file, `flips`, `last_flip_at`), one row per file of a shard that went `flaky`. Keyed by `repoId` since #92, so a new upload of the same repo sees it and deleting a workspace keeps it (D3). |
| **`blocking`** | Whether a failure counts toward `ok`. Quarantined tests are not blocking. |
| **quarantine** / **`quarantined[]`** | A known-flaky test still **runs**, and its outcome is recorded, but it is excluded from `ok`. It leaves after M consecutive passes across ≥ D distinct hashes. |
| **`flake_status`**, **`propose_quarantine`** | Proposed MCP tools: read-only, and create-a-pending-item-for-a-human. |
| **order-dependent / isolation bisection** | Fails with its shard-mates but passes alone. Bisection finds which neighbour causes it. |
| **pinned red** | A cached failure replaying forever. Fixed in #13, which caches only passes; failures are never cached, even confirmed ones or ones a rerun turned green (oracle LAW 3). |

### shard-balancing.md

| Term | Meaning |
|---|---|
| **LPT** (longest processing time first) | **Shipped in #31** (see `partitionIntoShards`). Sort files by past duration, longest first, and put each on the least-loaded shard. Within 4/3 of optimal. |
| **floor** | `max(longest file, W/N) + startup`. No partitioning beats it. |
| **`imbalance`** | **Shipped in #31** on each `suites[]` entry, and at the top for the primary suite: `{maxOverMean, tailWasteMs, floorMs?}` over the executed shards, each timed `endAt − dispatchedAt`. **Tail waste** = `N·max − Σ` shard time. `floorMs` (the longest file) only when the runner reported per-file times. Absent when every shard was cached. |
| **`s`, `s_cpu`, `W`, `C`** | Startup per shard, startup CPU, total test work, effective cores (remote vCPUs for Cloudflare). |
| **`suggestedShards`** | Proposed output of the shard-count model (option C). |
| **calibration shard** | A no-op test run per (runner, isolation). Its wall time *is* `s`. |
| **phases** | `queued→dispatched`, `isolationReady`, `staged`, `runnerBoot`, `testWork`, `exit→result`. As fields: `dispatchedAt`, `readyAt`, `workStartAt`, `endAt`, plus `cachedFromMs` (original time on a cache hit). **Shipped in #31** on every `shards[]` entry, in ms since the `run_test` call began: `readyAt` for process, namespace and Firecracker (not Cloudflare); `workStartAt` = `endAt` − the runner's summed per-file times, for `bun`, `vitest` and `go-test`. `staged`, `runnerBoot` and `exit→result` as separate phases are still proposed. |
| **work stealing** (option D) | Shards pull batches from a live queue. Needs per-file caching. |
| **partition churn** | Rebalancing changes a shard's file set, and so its cache key, which costs warm hits. Since #31 it is held down by the frozen split, duration bucketing, and keeping a split whose shards are all cached (shard-balance oracle LAW 2). |

### runtime-trace-selection.md

| Term | Meaning |
|---|---|
| **trace** | What one shard touched inside the revision while it ran, recorded by wrapping the shard command in `strace --seccomp-bpf`. Three sets: **read** (opened, stat'ed, exec'ed), **probed** (looked for but missing, `ENOENT`), **listed** (directories read). Paths outside the revision, files the shard wrote, and tool caches are left out. `TESTFAF_TRACE=auto\|off`; without strace nothing is recorded. |
| **trace manifest** / **`traces`** | Proposed table, one row per (workspace, runner, test file): `{read: {path: sha256}, probed: [path], listed: {dir: hash}}`. A shard's trace is given to every file in it. The manifest stores content hashes, so it can be checked against any revision. |
| **`coverage: "traced"`** | Proposed `selection.coverage` value: some tests were skipped because every input they touched is unchanged. |
| **full-run file** (`invalidators.ts`) | Proposed replacement for `GLOBAL_INVALIDATORS`: a built-in polyglot list of lockfiles, manifests, configs and migrations. Changing one runs the whole suite. |
| **lookup key** / **result key** | Proposed two-level cache key (`v:4`). The lookup key drops `snapshotHash` and names the shard's stored manifest. The result key adds that manifest's digest taken on the current revision, so an edit no test in the shard touched still hits. |
| **`explain`** / **`selection.tests[]`** | Proposed opt-in `run_test` flag (`--explain` on the CLI). Lists every test with `selected` and `why` (`no-trace`, `graph`, `changed`, `input-changed`, `probe-appeared`, `dir-changed`, `full-run`, `unchanged`). |
| **completeness oracle** | Proposed per-runner check that a file only that runner's test reads is seen by the trace. A runner that fails it stays on full runs. |

### test-weakening.md

| Term | Meaning |
|---|---|
| **test weakening** | Making tests pass by loosening them. Patterns A–I: assertion removed or loosened, new doubles, disabled, flake masking, swallowed failure, expectation rewritten, deleted, and **gate narrowing** (a "final" run with `files` or `filter`). |
| **trajectory** / **`red_to_green_test_only`** | **Shipped (first slice).** The sequence red → test-only edit → green. The strongest signal. Walking back from a green run, every revision must have changed only test support files (`isTestSupport`: test files, test config, snapshots, test folders), and the latest run on the revision before them failed a test. Per run, not per test. |
| **`TestIntegrity`** | **Shipped as plain functions** in `src/services/integrity.ts` (`compareTestFiles`, `countNotes`, `trajectoryNote`), called by the orchestrator; not a separate service. |
| **`integrity` / `integrity.notes[]`** | **Shipped (first slice).** `{baseRevisionId, notes[]}` on `modify_test` (against the parent), `run_test` `mode:"all"` (against the base, below) and `send_code_diff` (the edit's notes plus the trajectory). Present only when there is a note. Each note has a `code`, the class as `pattern` (A, D, H, I), and `file`/`before`/`after`/`redRunId` where they apply. Never changes `ok`. |
| **integrity base** | The revision a `mode:"all"` run's notes compare with: the last green revision before this one (for the primary runner), else the upload root. Same rule as fail-before's *before*. |
| **risk score** | Deterministic and documented, and shown to the agent. The human report lists every finding whatever the score. Not shipped: no formula is settled yet. |
| **`strict: true`** | Opt-in. Makes `ok` false only for an unjustified test-only edit that turned red to green. |
| **`differential: true`** | Opt-in flag: run old tests on new code. |
| **`baseRef`** | Optional on `upload_test`. The base becomes the git merge-base, so weakening from before the upload shows up. |
| **`/v0/workspaces/:id/test-changes`** | Proposed reviewer endpoint (JSON + Markdown). |
| **patch deletions in `deletedFiles`** | **Shipped (first slice).** A file a `patch` removes (a deletion, or a rename's old name) is now listed in `deletedFiles`, not only in `changedFiles`. |
