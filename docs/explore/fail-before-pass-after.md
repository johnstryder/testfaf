# Fail-before / pass-after: engine side

Status: first slice shipped for **bun** (#30, 2026-12-19): per-test JUnit results, `forkOverlay`, the automatic
before-run with signals 1 and 3, and the memo table. Still open: §7. Written 2026-12-18 and revised the same day
after the Q&A (§6).
Terms follow `docs/GLOSSARY.md`.

**The idea.** When a revision adds or changes tests, also run those tests on the build *without* the fix. If a
test passes on both builds, it tells you nothing about the fix. If it fails on the old build for an unrelated
reason (a missing `.refund-banner` selector, an import of a function that doesn't exist yet), it proves nothing
either. The useful case is narrow: **the test fails on the old build, with an assertion about the behaviour the
change touched, and passes on the new one.**

**Decided scope:** this is **analytics, not a gate**. It runs automatically. It never sets `ok: false` and adds
no MCP tool. The engine computes per-test verdicts and attaches them to the `run_test` response. Storing
history and drawing charts is out of scope for this repo: whatever consumes `run_test` responses can do that.

---

## 1. What already makes this cheap

| Need | What exists | Where |
|---|---|---|
| An immutable "before" build | `modify_test` forks a new revision with `parent_revision_id`. The parent is never mutated: hardlinks are broken before a file is overwritten. | `src/services/snapshot-store.ts:554-680`, `:620`, `:649` |
| A list of what changed | `changedFiles` is stored on each revision. `pathsInPatch` picks up deleted, renamed and mode-only files. | `snapshot-store.ts:27`, `:295-307` |
| Walking back through the revision chain | `changesSinceGreen` takes the union of `changedFiles` back to the last green revision. | `snapshot-store.ts:709-724`, `green_runs` `:386` |
| A cheap "old source + new tests" build | A fork of any revision with files laid over it: `cloneDirFast` plus overwrite. | `snapshot-store.ts:152`, `:554+` |
| Telling test files from source files | The detector's `testFiles` for each runner and suite. | `src/services/detector.ts:194`, `src/schema.ts:41,51` |
| Running only certain files | `mode: "files"`. | `src/services/orchestrator.ts:178` |
| Linking a test to the changed source | `collectShardClosure` gives a test's import closure. | `src/services/graph.ts:355` |
| Isolation and speed for the extra run | Every backend behind `sandbox.execute`, including Firecracker restore at ~10-25 ms. | `src/sandbox/backend.ts:39`, `src/sandbox/firecracker.ts:296` |

**Gaps:**

- **No per-test results.** `parseOutput` returns counts only (`detector.ts:785`). Shard commands ask for no
  structured reporter (`detector.ts:643+`). Classifying each test needs JUnit or JSON reporter output: test ID,
  `<failure>` vs `<error>`, message, file and line. This is the main cost, and `flake-quarantine.md` needs the same thing.
- **Failures aren't cached** (only passing results since #13, `orchestrator.ts:338`). The before-run is
  *meant* to fail, so it re-executes every time unless the verdicts are memoized (§2.5).
- **Every new revision becomes latest** (`snapshot-store.ts:663`). The overlay needs `forkOverlay`, a synthetic
  fork that doesn't.
- **Output is truncated at 128 KiB** (`backend.ts:49`). A stdout fallback parser has to work within that limit.

---

## 2. Design

### 2.1 Choosing "before"

**Default: the last green revision on the chain**, the place where `changesSinceGreen` stops. In an agent
session that is the state before this fix attempt began: the existing tests pass, the bug is there, and the new
test doesn't exist yet. Fallback: the upload root. Callers may pass `againstRevisionId` to override it, for
example the merge-base in CI. *(I set this default myself. The immediate parent often already contains the fix,
because agents edit source first and tests second.)*

### 2.2 Which tests are new or changed

1. `delta`: the union of `changedFiles` from before to after, the same walk as `changesSinceGreen`.
2. `testDelta = delta ∩ testFiles`, plus **fixtures, `conftest.py`, `testdata/` and test helpers**.
   **Decided: snapshot files (`__snapshots__`, `*.snap`) are never copied over.** The old build keeps its own, and a
   snapshot-only failure counts as `errors_on_before`. Otherwise almost any snapshot test would "fail correctly".
3. `srcDelta = delta − testDelta`. If either side is empty, skip the check.
4. Judge **test IDs** (`file::fully.qualified.name`), not files. New IDs are judged. Unchanged IDs in a changed
   file are judged only if their body overlaps the diff hunks (v2).

### 2.3 Running it (automatic)

When `run_test` selects any test file in `testDelta`, and `srcDelta` is not empty:

```
overlay = forkOverlay(before, after[testDelta])   # hardlinks, never latest, hidden from listings
runB    = run(overlay, files = test files in testDelta, reporter = junit)
```

The after-side result comes from the `run_test` call itself, so there is no second after-run. Any before-side
failure is rerun once without the cache. That rerun also feeds the flake analytics (§3).

### 2.4 Test verdicts

| after | before | Verdict |
|---|---|---|
| fail | any | `fails_after`: an ordinary failure, nothing to judge yet |
| pass | pass | **`passes_on_both`**: does not catch the change |
| pass | assertion failure in the right place | **`fails_correctly`** |
| pass | failure, but not an assertion, or in the wrong place | **`fails_wrong_reason`** |
| pass | won't compile or collect, missing symbol, snapshot-only failure | **`errors_on_before`**: no conclusion |
| pass | fail, then pass when rerun | **`flaky_on_before`** |

Because this is analytics only, `passes_on_both` is a label, not a judgement. Refactors are *expected* to produce it.

**What counts as the right reason** (cheapest signal first; each one produces a short `reason` string):
1. **Kind of failure.** JUnit `<failure>` or an assertion error type counts. These are wrong reasons: `<error>`,
   `TypeError`/`ReferenceError`, import or compile errors, timeouts, Playwright locator timeouts, and crashes in
   `beforeEach` or fixtures.
2. **Where it failed.** The top frame in the test file should be on an assertion line inside the added hunk.
3. **Coupling to the change.** The test's import closure should include at least one `srcDelta` file.
4. **`expect` hint (optional).** `run_test` / `modify_test` may carry `expect: [{ test, kind, messageMatches }]`.
   It is the strongest signal but not required. Without it, `confidence` is capped at `medium`.

### 2.5 Output and memoization

Add an optional `failBefore` block to `RunTestResponse` (`schema.ts:153`). The agent can ignore it, and `ok` is unaffected:

```ts
failBefore?: {
  before: string; overlayRevisionId: string; srcDelta: string[];
  tests: Array<{ id; file; verdict; confidence: "high"|"medium"|"low";
                 before: { status; kind; message /* ≤300 chars */; file; line } | null;
                 after: { status }; reason: string }> }
```

Memoize it per `(before snapshotHash, overlay snapshotHash, runner)` in a small table next to `green_runs`, so
repeated `run_test` calls on the same revision don't rerun the old build. The engine keeps no history of verdicts.

---

## 3. Flaky tests

This is why it should run on every `run_test`: each before-run is extra evidence about each test.
- A before-side failure that passes on rerun is `flaky_on_before`. The same test ID with different outcomes on
  the same snapshot hash is exactly the flake signal from `flake-quarantine.md`.
- The overlay run is an extra, independent run of the newest tests, which are the ones most likely to be flaky.
  That makes it cheap flake sampling where it matters most.

---

## 4. Relation to mutation testing

This is mutation testing with **one real mutant**. The code before the fix is the mutant, and only the new
tests are asked to catch it. Mutation testing measures whether a whole suite is good enough, using many
synthetic mutants. This measures whether *this test* guards *this change*, at roughly the cost of one extra run
of a few files. Refactors that pass on both builds are the equivalent-mutant problem in another form.

Next step (v2): **diff-scoped mutation.** Mutate only the `srcDelta` lines, using the same overlay machinery, for
tests that `passes_on_both` or to give `fails_correctly` more confidence.

---

## 5. First slice (engine)

1. JUnit/JSON reporter flags and per-test parsing for **bun, vitest/jest and pytest**, as an optional
   `ShardResult.tests` (bump the cache key `v`, `cache.ts:42`). Shared with the flake work.
2. `forkOverlay`: a synthetic fork that doesn't move `latest_revision_id`.
3. Automatic before-run plus classification (§2.3-2.4, signals 1-3), and the `failBefore` block on `run_test`.
4. The memo table.

---

## 6. Decisions (Q&A, 2026-12-18)

1. **Purpose:** analytics only. It runs automatically on `run_test`, never blocks, and there is no `verify_tests` tool.
2. **Where it is shown:** not in this repo. The engine only emits `failBefore`; no dashboard and no GitHub check here.
3. **Overlay contents:** fixtures, conftest, testdata and helpers are copied; snapshot files are not.
4. *Defaults I set:* "before" = the last green revision (§2.1); the `expect` hint is optional (§2.4); verdicts are memoized per
   snapshot pair (§2.5).

---

## 7. What the first slice left for later (2026-12-19)

- **Per-test results for vitest, jest and pytest.** Only bun asks for a JUnit report so far; other runners get
  `failBefore.skipped: "unsupported_runner"`. jest can use `--json` (its normal output goes to stderr), vitest a
  second `junit` reporter, pytest `--junitxml`, each written to a temp file and printed after the run the way bun's is.
- **Signal 2 (where it failed).** bun's JUnit `<failure>` for an assertion carries no stack frame, so the place
  of the failing assertion inside the added hunk is not checked yet.
- **Signal 4, the `expect` hint**, and `againstRevisionId` on `run_test` (§2.1).
- **Judging unchanged test IDs inside a changed file** by hunk overlap (§2.2 step 4): every test in a changed
  test file is judged for now.
- **Running the before-side in parallel with the after-run.** It runs after the suite, so it adds its time to
  `wallTimeMs` on runs that select a changed test file (only the first time: the memo answers repeats).
- **Flake analytics from the rerun (§3)**: the rerun only labels `flaky_on_before`; nothing is recorded.

