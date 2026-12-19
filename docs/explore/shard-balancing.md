# Shard balancing

Status: first slice partly shipped in #PRNUM (2026-12-19): step 1 (phase timestamps, `cachedFromMs`, `imbalance`) and step 4 (per-file durations and LPT with frozen partitions). Steps 2, 3 and 5 are still open. Written 2026-12-18 against `aa17010`; code citations re-pointed to `9936eaf` (after #13). Section 1 describes the code before #PRNUM.

## TL;DR

- Today the shard count is "as many as allowed" and files are dealt round-robin. testfaf never measures startup separately from test work and keeps no run history, so it can't tell when a shard is too slow, too fast or not worth having.
- Balancing only pays off when there are more files than shards. With 16 files and 16 shards (the benchmark), each shard gets one file, and only shard count and startup cost matter.
- Build the data first, then the algorithms. Emitting per-shard phase timings on every `run_test` makes imbalance visible to agents, and a small per-file duration store gives LPT its input.
- Dashboards are out of scope for the open-source engine: it emits the data, and stores, aggregates and renders live elsewhere.
- Keeping the cache key stable is the hidden constraint. The cache key is the exact file set of a shard, so any repartitioning (LPT, stealing, a new test file) turns into cache misses.

## 1. Current behavior

**Partitioning.** `partitionIntoShards` (`src/services/orchestrator.ts:82-93`) deals files out with `idx % count`, in whatever order the detector returned them (`orchestrator.ts:173`). It never looks at durations. Files from the same directory are usually adjacent, so a slow directory such as `e2e/` gets spread evenly only by luck. `cargo-nextest` is the exception: every shard gets the *full* file list (`orchestrator.ts:251-254`) and splits it itself with `--partition count:i/N` (`src/services/detector.ts:694-708`).

**Shard count.** `orchestrator.ts:239-248` sets `min(req.shards ?? maxConcurrency, maxConcurrency, selectedTests.length)`. `maxConcurrency` defaults to the host CPU count (`src/config.ts:73-77`). In practice that means "one shard per file, up to the core count". Nothing in that choice depends on the runner, its startup cost, the isolation backend, or how many vCPUs the remote side has: with `cloudflare`, each slot has 1 vCPU, yet the count still comes from the *local* host's cores. Runners where `supportsSharding` is false (`cargo-test`, `zig-test`, and since #13 `ctest`/`gtest`; see `detector.ts:247-252`) get 1 shard. All shards run concurrently (`orchestrator.ts:344`). The schema comment "auto based on test count & CPUs" (`src/schema.ts:122`) overstates the logic.

**Worker flags per runner** (`detector.ts:643-786`). This is the nested-parallelism risk: N shards × M internal workers.

| Runner | Flag today | Nested fan-out? |
|---|---|---|
| vitest | `--maxWorkers=1` (`:666`) | capped (this cap is the 6.1s → 1.35s fix) |
| jest | `--runInBand` (`:676`) | capped |
| bun, node-test, pytest | none | single process by default (pytest has no xdist) |
| playwright | none (`:670-674`) | **uncapped**: uses the project config's `workers`, whose default is half the cores. The benchmark only escapes this because its fixture sets `workers: 1` (`bench/run-language-benchmarks.ts:402`) |
| go-test | none (`:714`) | **uncapped**: `-p` defaults to GOMAXPROCS, so each shard runs packages in parallel |
| cargo-nextest | none | **uncapped**: `test-threads` defaults to the CPU count. This explains the 0.9x result |
| maven / gradle | `-B` / `--no-daemon` | no fork fan-out, but a cold JVM (plus the Gradle daemon) on every shard |
| ctest, dotnet | ctest: `-j <jobs>` inside its single shard (since #13, `src/services/cpp.ts:43-44`); dotnet: none | ctest now runs its tests side by side within one shard, so there is no N × M; `dotnet test` runs assemblies in parallel |

**Recorded durations.**
- `ShardResult.durationMs` (`schema.ts:146`) means something different on each backend:
  - process: spawn to exit (`src/sandbox/backend.ts:62,93`).
  - firecracker: `max(guestDur, host time from vsock connect)` (`src/sandbox/firecracker.ts:182,256`). The snapshot restore (`/snapshot/load`, around `firecracker.ts:428-441`) happens *before* that window, so restore cost is invisible.
  - cloudflare: the Worker-side figure (`src/sandbox/cloudflare.ts:147-150`), which covers `ensureRunning` + file staging + exec (`deploy/cloudflare/worker.ts:88-117`). It leaves out the client↔Worker round trip of about 150 ms.
- On a cache hit, `durationMs` is overwritten to `0` (`orchestrator.ts:289`). The original timing does survive inside `shard_cache.result_json`, but only per file-set.
- At run level there are `wallTimeMs` (which also counts revision lookup and graph selection) and `summedShardMs` (`orchestrator.ts:347-355`).
- **Nothing is persisted per run.** The only result table is `shard_cache` (`src/services/snapshot-store.ts:393`; since #13 it holds passing shards only, and `green_runs` marks green revisions without any timings), and nothing records per-file durations.

**Fixture blind spot.** Every benchmark test sleeps 150 ms (`bench/run-language-benchmarks.ts:102,128,…`) and files == shards. Imbalance can't show up in that setup.

**Aside, a bug (fixed in #13).** For nextest, every shard has the same `files`, and `computeKey` left out `shardIndex`, so all N shards wrote and read the same cache key and a warm run reported one partition's result N times. `computeKey` (`src/services/cache.ts:38-54`) now includes `partition` (`${shardIndex + 1}/${shardCount}`, set at `orchestrator.ts:278`).

### How bad is round-robin? (simulation, 500 trials, log-normal durations with a 150 ms median)

| Scenario | RR max/mean | LPT max/mean | RR wall | LPT wall |
|---|---:|---:|---:|---:|
| 200 files / 16 shards, σ=1 | 1.75 | **1.09** | 5.5 s | **3.4 s** (−38%) |
| same, but slow files clustered at the end of the list (e.g. `e2e/`) | 2.33 | 1.56 | 20.6 s | 13.9 s |
| 32 files / 16 shards, σ=1.5 | 4.88 | 4.50 | 5.3 s | 4.9 s |

The last row is the key lesson. With only 2 files per shard, the **single slowest file sets the floor** (wall ≥ `max(longest file, W/N) + startup`) and no partitioning algorithm helps. The right advice there is "use fewer shards" or "split that spec".

## 2. Options

| Option | What it fixes | Costs / risks |
|---|---|---|
| **A. LPT bin packing from past durations.** Sort files by duration descending and put each on the least-loaded shard; unknown files get the median. | Tail imbalance when files ≫ shards. The result is within 4/3 of optimal. | Needs per-file history. Membership shifts whenever durations drift, which **churns the cache keys**. To soften that, round durations to log₂ buckets and break ties deterministically by path. It doesn't help when files ≈ shards. |
| **B. Minimum work per shard** for runners with expensive startup. Cap N at about `W / (k·s)`, so each shard does at least k× its startup in real work. | Maven, Gradle, Playwright and `dotnet` spending ~80% of the time booting. | Needs a measured `s` for each (runner, isolation) pair. A static k (e.g. 1) is crude but already better than today. |
| **C. Pick N from a model.** `wall(N) ≈ max( s + max(W/N, longest file), (N·s_cpu + W)/C )`, where C is the effective cores (remote vCPUs for cloudflare). | Picks the knee automatically and explains the data: Maven at 0.6x on 4 vCPU, and Firecracker-in-CF at 4 VMs > 8 > 16. | Garbage in, garbage out until `s`, `s_cpu` and W are measured. Nested runner fan-out breaks the CPU term, so fix the worker flags first. Pairs naturally with A and B. |
| **D. Work stealing from a live queue.** Shards pull batches of files until the queue is empty. | Imbalance with *no* history, which suits first runs and the affected mode. | Most runners take their file list up front, so every pull is a new runner invocation that pays `s` again. It only makes sense on warm, cheap-start backends (bun on process, Firecracker snapshots, warm CF slots) with batch ≥ 2. Batch membership is nondeterministic, so cache hits need **per-file** caching, which means parsing per-file pass/fail (JUnit or JSON reporters). This is the largest change. |

Order to adopt them: B and C (cheap, and they target the effects the benchmarks actually showed) → A (once history exists) → D only if per-file caching happens for other reasons.

## 3. Splitting startup cost from test work

Capture these as timestamps relative to run start, not just durations, so shard overlap and the tail can be reconstructed:

| Phase | Process | Firecracker | Cloudflare |
|---|---|---|---|
| `queued → dispatched` | orchestrator | orchestrator | orchestrator |
| `isolationReady` (spawn / restore / container up) | `Bun.spawn` returns | around `/snapshot/load` | Worker: `ensureRunning()` done |
| `staged` (files in place) | n/a | wire payload sent | stdin manifest consumed |
| `runnerBoot` (until the first test starts) | from the runner report | guest-side | from the runner report |
| `testWork` | from the runner report | from the runner report | from the runner report |
| `exit → result back` (teardown + transport) | exit → parse | `guestDur` vs host time | client elapsed − Worker `durationMs` |

Getting `testWork` from the runner, cheapest first:
- vitest already prints `Duration … (transform, setup, collect, tests, environment, prepare)`.
- go `-json` and nextest libtest-json give per-test elapsed times.
- jest `--json` exposes `perfStats` per file.
- pytest `--junitxml`, surefire XML, Playwright's JSON reporter and bun `--reporter=junit` give per-file times.

Those per-file times are also LPT's input. **Fallback that works for every runner:** a one-off **calibration shard** per (runner, isolation) that runs an empty or no-op test. Its wall time *is* `s`, and then `work ≈ shard − s`.

## 4. What the engine emits

These are agent-facing fields on every `run_test` response. Storing them across runs and charting them is out of scope here.

- Per shard: phase timestamps relative to run start (`dispatchedAt`, `readyAt`, `workStartAt`, `endAt`), plus `cachedFromMs` (the original duration on a cache hit, instead of `0`).
- Per run: `imbalance: { maxOverMean, tailWasteMs, floorMs }`. Use max/mean, because max/median jumps around at small N. `tailWasteMs` is `N·max − Σ shard ms` and `floorMs` is the longest single file, so an agent can tell imbalance that partitioning could fix from imbalance it can't.
- Advisory `suggestedShards` with its basis (`s`, W, C), once `s` is measured.

## 5. Recommended first slice

1. **Data.** Emit the section 4 fields from `run_test` (phase timestamps, `cachedFromMs`, `imbalance`).
2. **Fixture.** Give the bench log-normal per-file durations and files ≫ shards, so balancing becomes measurable.
3. **Cheap wins.** Cap Playwright `--workers=1`, go `-p 1` and nextest `--test-threads` per shard. Add a static minimum-work rule for JVM runners and Playwright (option B with a calibration shard).
4. **Then** LPT from per-file reporter timings for bun, vitest and go first, with duration bucketing to keep cache keys stable. The engine keeps only a small per-file duration estimate (an EMA keyed by workspace `name` + runner + file) as LPT input, not a run history.
5. **Then** a model-based `suggestedShards`, advisory only.

## Decisions (2026-12-18)

1. **History key:** `repoId` + runner, where `repoId` is the explicit `repo` field on `upload_test`, else the normalized `gitUrl`, else the upload `name` (see `repoId` in docs/GLOSSARY.md). *(Revised 2026-12-18; this replaces workspace `name` + runner.)*
2. **Cache vs balance:** keep partitions frozen and repack only when tail waste passes a threshold (starting point: 20% of wall time). This keeps most warm-cache hits.
3. **Per-file result caching:** later, not in the first slice. Revisit once the emitted data shows what cache churn costs. Until then, work-stealing (option D) stays parked.
4. **`suggestedShards`:** advisory first. It becomes the default when `shards` is omitted only after its predictions match measured wall times.
5. **Effective core count C:** a per-backend config value, with a one-time `nproc` probe inside the sandbox when it isn't set.
6. **Dashboards:** not part of the open-source engine. The engine emits the data (section 4); storage and panels live elsewhere.
7. **Polyglot suites as separate lanes:** deferred until multi-suite runs exist.

## What shipped in #PRNUM

- **Phases.** Every `shards[]` entry has `dispatchedAt` and `endAt`, in ms since the `run_test` call began. Executed shards add `readyAt` (process spawned, namespace overlay up, microVM restored; Cloudflare doesn't report it yet) and, for `bun`, `vitest` and `go-test`, `workStartAt` = `endAt` − the runner's summed per-file times. A cache hit has `cachedFromMs`.
- **`imbalance`** per suite (and at the top for the primary suite), over executed shards timed `endAt − dispatchedAt`. `floorMs` only when per-file times were reported.
- **Per-file times** come from the runner's normal console report. Bun and vitest hide it when they detect an agent, so bun shards get `CLAUDECODE=0 AGENT=0` and vitest gets `--reporter=default`.
- **Duration store** (`file_durations`): EMA per decision 1's key (`repoId` + runner) and file.
- **Frozen partitions** (`shard_layouts`), per decision 2. "Tail waste passes 20% of wall time" is read as shards idling more than 20% of the run on average: `tailWasteMs / N > 0.2 · max`, i.e. `maxOverMean > 1.25`. The literal `tailWasteMs > 0.2 · wall` would fire on almost any imbalance at N = 16. A repack also needs LPT to finish sooner on the bucketed estimates, so an imbalance no split can fix doesn't churn. A frozen split whose shards are all cached is always kept, so learning durations never costs a warm hit.
