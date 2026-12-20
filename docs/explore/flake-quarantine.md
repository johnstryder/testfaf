# Flake detection & quarantine — exploration

Status: §6 step 2 shipped in #27 (doubtful reds rerun ×2, `flakeStatus` per shard); the rest is design only. Date: 2026-12-18, updated 2026-12-19.

**The problem.** testfaf exists to give agents a fast, *deterministic* signal. A flaky test teaches an agent that "red" is negotiable. Once it learns that, it reruns until green, adds skips, or stops trusting real failures. Today testfaf makes this worse in two ways: it caches a lucky pass of a flaky test (since #13 it no longer caches failures), and it gives the agent no way to tell "known flake" from "you broke it".

---

## 1. What testfaf records today

| What | Where | Granularity |
|---|---|---|
| Shard result: `files[]`, `ok`, `exitCode`, `passed/failed/skipped` counts, `durationMs`, full `stdout/stderr` | `src/schema.ts:135-151` | **per shard (a set of files)** |
| Counts come from regexes over the runner's text summary. Fallback: `failed = exitCode≠0 ? 1 : 0` | `src/services/detector.ts:785-958` | per shard, counts only, **no test names** |
| Run response (`runId`, totals, `shards[]`) | `src/schema.ts:153-174`, built at `src/services/orchestrator.ts:362-390` | per run, **returned but never stored** |
| `shard_cache(cache_key, result_json, created_at)` | `src/services/snapshot-store.ts:393-397` | one row per (content hash, linked-folder fingerprint, runner, sorted files, filter, isolation, allFiles, nextest partition); passing results only since #13 |
| Cache key | `src/services/cache.ts:38-53` | includes shard index and count only for nextest (`partition`, added in #13) |
| `workspaces`, `revisions` (with `snapshot_hash`, `changed_files_json`) | `src/services/snapshot-store.ts:364-384` | per revision |

**Gaps**
- **No per-test-case identity.** A failure is "shard 3 had 1 failure among `a.test.ts, b.test.ts`". Neither flakes nor quarantine can be keyed on that. No runner is run with a structured reporter (JUnit/JSON) (`detector.ts:643+`).
- **No history.** `runId` is random (`orchestrator.ts:160`) and nothing is written to the database except the latest cache row, which `INSERT OR REPLACE` overwrites (`cache.ts:67-70`), and, since #13, a `green_runs` row when an unfiltered run passes (`snapshot-store.ts:726-731`). It is impossible to ask "how often has this passed on this hash".
- **Crash, timeout and assertion failure look alike** apart from the exitCode 124 convention (`sandbox/backend.ts:88`).
- **No record of which files shared a shard with which**, beyond the transient `files[]`. That record is needed for isolation-flake detection.

**Cache interaction (the important part)**
- ~~testfaf cached **failures as well as passes**. Only timeouts were skipped. So one unlucky run of a flaky test was **pinned red** for that content hash until someone passed `noCache`.~~ Fixed in #13: `orchestrator.ts:337-340` caches only passing, non-timed-out shards, so a flaky failure clears on the next run. One lucky run is still **pinned green** and hides the flake. The cache still turns a probabilistic pass into a permanent one, and that is exactly the wrong lesson for an agent.
- The cache key includes the *sorted file set* (`cache.ts:46`), so changing shard composition (a different `shards` value) gives a miss. That is good for detection, but it means a pass in one grouping says nothing about another grouping.
- `snapshotHash` covers file contents, executable bits and in-project links (`fingerprint.ts:42-70`), and since #13 the cache key adds a fingerprint of linked folders such as `node_modules` (`fingerprint.ts:79-156`). It does not cover the rest of the environment (runtime version, image, time). The cache treats "same content" as "same outcome", and that equivalence is the thing flakes violate.
- Side bug found while reading (fixed in #13): for `cargo-nextest` every bucket gets the full file list (`orchestrator.ts:251-254`) and partitions by `--partition count:i/n` (`detector.ts:703-704`). The cache key ignored `shardIndex/shardCount`, so **all nextest shards shared one cache key** and a warm run returned the same shard result N times. `computeKey` now includes `partition` (`orchestrator.ts:278`, `cache.ts:50`).
- ~~`AGENT.md:86` already tells agents to use `noCache` "when diagnosing flaky tests". So the workaround is documented and the feature is not.~~ `AGENT.md` now says to trust `flakeStatus` and not rerun.

---

## 2. Detection

All detection needs a **`test_outcomes` history table**: `(repo_id, test_id, snapshot_hash, runner, isolation, shard_peers_hash, attempt, outcome, duration_ms, run_id, ts)`, where `test_id = runner + file + case name`. Until per-case parsing exists, fall back to `test_id = file`.

| Signal | How | Confidence | Cost |
|---|---|---|---|
| **Same hash, different outcome** | Same `test_id` + `snapshot_hash` + env shows both pass and fail in history | Very high. This is the *definition* of a flake | Free once history exists |
| **Auto-rerun on failure (when in doubt)** | Rerun the failing files **N=2** times in a fresh sandbox **only if** the test has flake history, or it passed on the parent revision. fail→pass ⇒ `flaky`, fail→fail→fail ⇒ `failed`. Any other red reports immediately (decision D2) | High. Misses a test's *first* flake when it has no history and no green parent | 1–2 extra executions on doubtful reds only |
| **Isolation-sensitive** | On a confirmed fail, rerun the failing file **alone** (shard of 1). Fails together but passes alone ⇒ `order/isolation-dependent`. Record `shard_peers_hash` so the culprit peer can be bisected later | High for "it's the peers", low for *which* peer without bisection | 1 extra execution; bisection is opt-in |
| **Timing-sensitive** | Track per-test duration distribution. Flag when failures cluster near the timeout (`timedOut`) or at p95+ duration, or when the test passes with `timeoutMs×2` | Medium. Correlation, not proof | Free (durations already measured per shard) |
| **Isolation-backend-sensitive** | Same hash passes under `process` and fails under `firecracker`/`cloudflare` (isolation is already in the cache key) | Medium. Often a real env bug, not a flake | Free from history |

**Cache rules for flake-awareness**
1. **Never cache a failure that a rerun turned green.** Store the shard as `flaky` with both attempts, not as `ok`.
2. **Never cache a failure, even a confirmed one.** Decided 2026-12-18: cache oracle LAW 3 ("always rerun failures", `oracles/cache.oracle.ts`) wins, and the code caches only passing, non-timed-out shards. A confirmed red costs its full time on every rerun; reruns of a red revision are what `flakeStatus` history is built from.
3. **A cache hit on a test known to be flaky is annotated.** It still returns, but it says "cached pass, this test is flaky at 12% on recent hashes", so a lucky pass does not silently hide the flake.
4. Optional background **"flake sweep"**: re-execute cached green shards of quarantined tests off the critical path, so detection does not depend on cache misses.

---

## 3. Quarantine policy

- **Who quarantines**
  - **Automatic (system):** a test that shows pass+fail on the same hash, or flips under the auto-rerun ≥ K times in a window (start with K=2 over 7 days), is quarantined automatically, with a reason and the evidence `run_id`s.
  - **Humans** can quarantine or unquarantine through the API or CLI with the optional `TESTFAF_ADMIN_TOKEN`, and must give a reason. Calls with `TESTFAF_API_TOKEN` (agents) cannot (decision D4). Accounts and named users stay in testfaf-web, per `AGENTS.md`.
  - **Agents can *propose* quarantine, never apply it.** An agent that can quarantine its own red test has a built-in "make it green" button. That is the exact failure mode from Reddit.
- **How quarantined tests still run:** they run in their normal shard. Their outcome is recorded in history and reported under `quarantined[]`, but it is **excluded from `ok`**, except when the revision's changed files touch the test file or its import closure (`src/services/graph.ts`). Then it blocks (decision D5). They are never skipped. Skipping stops evidence from accumulating, and then the test can never leave quarantine.
- **Leaving quarantine:** automatic after **M consecutive passes across ≥ D distinct hashes** (e.g. 30 passes over ≥ 5 hashes), or manual by a human after a fix. If a test flips again within 14 days of leaving, it is re-quarantined with a higher bar.
- **Avoiding a graveyard**
  - Every entry has an **owner** (from CODEOWNERS, or whoever quarantined it) and an **age**.
  - **Hard TTL** (e.g. 30 days). On expiry the test must be fixed, deleted, or re-quarantined by a human with a new reason. It never renews silently.
  - **Budget:** cap quarantine at X% of tests, or N tests per repo. Over budget, the run reports a top-level warning.
  - A test that *always* fails in quarantine is not flaky, it is broken. After 20 straight fails, eject it to "failing" so it shows up as a real red.

---

## 4. What the agent gets through MCP

Add a per-failure **classification** to `run_test` results. The agent should never have to infer it from counts:

```jsonc
"failures": [
  { "test": "api/user.test.ts > creates user", "flakeStatus": "regression",
    "evidence": "passed on parent revision rev_abc (same test, 3/3)", "attempts": ["fail","fail","fail"] },
  { "test": "ws/reconnect.test.ts > retries", "flakeStatus": "known_flake",
    "quarantined": true, "flakeRate": 0.14, "attempts": ["fail","pass"], "blocking": false },
  { "test": "db/pool.test.ts", "flakeStatus": "new_flake", "attempts": ["fail","pass"], "blocking": false,
    "note": "first observed flip; not your change — proposed for quarantine" },
  { "test": "cache/lru.test.ts", "flakeStatus": "order_dependent", "attempts": ["fail","pass(alone)"], "blocking": true }
],
"ok": false,          // computed over blocking entries only
"blockingFailures": 1
```

Flake statuses (`flakeStatus`): `regression` (fails now, passed on the parent revision), `failed` (consistently fails, no baseline), `known_flake`, `new_flake`, `order_dependent`, `timeout`, `infra` (crash or sandbox error).

Rules for the agent:
- `ok` means **"you broke nothing"**. The agent never reruns to get green. testfaf has already done the reruns.
- Add **`regression` vs. parent revision**. testfaf already tracks `parent_revision_id`, so "this passed before your edit" is the strongest signal an agent can get. A cheap version: on failure, look up history or the cache for the same test on the parent hash.
- New tools: `flake_status(workspaceId, test?)` (read-only) and `propose_quarantine(test, reason)` (creates a pending item for a human, does not change `ok`).
- ~~Update `AGENT.md:86`: remove "use `noCache` for flaky tests" and replace it with "trust `flakeStatus`; do not rerun".~~ Done with §6 step 2.

---

## 5. Dashboard panels

| Panel | Question it answers | Audience | Build? |
|---|---|---|---|
| **Quarantine list with age, owner, TTL, flake rate, last flip** | "What are we ignoring, for how long, and who owns it?" | Human (team lead / owner) | **Yes, first.** This is the anti-graveyard tool |
| **Flake leaderboard** (flips per test over 7/30d, ranked by *cost* = flips × rerun seconds) | "Which flakes hurt most; what should we fix first?" | Human | **Yes.** Rank by cost, not raw rate |
| **Agent reruns wasted** (extra executions and seconds spent on reruns that flipped; agent-initiated `noCache` reruns of the same hash) | "How much compute and agent time do flakes burn?" | Human (justifies fixing) | **Yes, cheap.** It is the ROI number. Also tracks whether agents still rerun manually |
| **Pass rate per test across reruns/hashes** (sparkline per test) | "Is this test getting better or worse; did the fix work?" | Human, on drill-down | Yes, but as the **detail view** of a leaderboard row, not its own panel |
| **Flaky only when sharded** (passes alone, fails with peers; peer-set co-occurrence) | "Which tests leak state into each other?" | Human (infra/test owner) | **Later.** High value per hit but rare. Needs per-test identity plus bisection first |
| **Timing-sensitivity** (duration distribution vs. timeout, failures overlaid) | "Is this flake a slow-environment problem?" | Human | Later. Fold into the test detail view |
| **Isolation-backend matrix** (pass rate by process/firecracker/cloudflare) | "Is this a backend/env bug, not a flake?" | Human (testfaf operators) | Maybe. Useful for testfaf itself, less for users |
| **Verdict mix per run** (regression / flake / infra share) | "Is the signal trustworthy right now?" | Human, and an agent-readable aggregate | Yes as one headline number: "% of red runs that were real" |

The agent should not read a dashboard. Everything it needs goes in the `run_test` response (§4). The dashboard is for the humans who own quarantine.

---

## 6. Recommended first slice

1. ~~**Stop caching unconfirmed failures**, and fix the nextest cache-key bug.~~ Done in #13: only passes are cached, and the cache key includes the nextest `partition`. The "pinned red" problem is gone; "pinned green" (cache rule 3) is not.
2. ~~**Auto-rerun doubtful failing files ×2** (flake history or a green parent revision; file-level) and add `flakeStatus: failed | flaky | timeout` per shard. Still no per-test parsing.~~ Done: a red shard is rerun as-is (same files, fresh sandbox) up to `FLAKE_RERUNS = 2` times, stopping at the first pass, when a file in it is in `flaky_files` or the parent revision is green and the file did not change in this revision (an edited or new test file has no baseline). Every failing shard gets `flakeStatus` and `attempts`. A `flaky` shard keeps `ok: false` and its first attempt's output, is never cached and does not mark the revision green, and each of its files gets a `flaky_files` row (file-level, so siblings too, as D1 accepts). Timeouts are not rerun. `flaky_files` is keyed on `repoId` (#92), so flake history outlives workspaces.
3. **Stable `repo_id`** on workspaces (from the git remote, or an explicit `repo` on `upload_test`), plus **`runs` + `shard_runs` history tables** (append-only, keyed on repo id + snapshot hash + file set + isolation, in the server's SQLite).
4. **File-level quarantine** (applied with the admin token, auto-proposed by the system). Excluded from `ok` unless the diff touches it, still executed.
5. **One dashboard page**: quarantine list with age plus a leaderboard plus the wasted-reruns counter, all from tables 3 and 4.

Next: per-test-case identity through structured reporters (vitest/jest/bun JSON, pytest/go JUnit, nextest libtest-json). Then `regression` vs. parent revision, isolation bisection, and auto-quarantine.

## Decisions (2026-12-18)

| # | Question | Decision |
|---|---|---|
| D1 | Unit of quarantine | **File-level for v1**, per-test-case later through structured reporters. Accepts over-quarantining sibling cases for now. |
| D2 | Rerun policy | **Rerun only when in doubt**: the test has flake history, or it passed on the parent revision. Other reds report immediately, so real failures stay fast. |
| D3 | History key | **Add a stable `repoId`**: the explicit `repo` field on `upload_test`, else the normalized git remote, else the upload `name`. History and quarantine outlive GC'd workspaces. |
| D4 | Quarantine authority | **Optional `TESTFAF_ADMIN_TOKEN`** next to `TESTFAF_API_TOKEN`. It is a generic role, not accounts, so it stays within the `AGENTS.md` boundary. testfaf-web maps its own users and keys onto it. |
| D5 | Can a known flake block? | **Yes, when the revision's changed files touch the test file or its import closure** (`graph.ts`). |
| D6 | Where history lives (settled by default) | **The server's SQLite**, next to `shard_cache`. The Cloudflare Worker only executes shards (`deploy/cloudflare/worker.ts:181`) and holds no state. |
| D7 | Thresholds (settled by default) | **Config defaults** (`K=2` flips/7d to quarantine, exit after 30 passes over ≥5 hashes, 30-day TTL, budget 5% of tests), overridable through env. Per-repo overrides can come later. |
