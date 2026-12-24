# Test weakening detection: exploration

Status: first slice shipped 2026-12-19 (`src/services/integrity.ts`); measured on `bench/` 2026-12-23 (`bun run bench:weakening`, see §8). Advisory `integrity.notes[]` on `modify_test`, `send_code_diff` and `run_test` `mode:"all"`: the trajectory (red → test-only edit → green), gate narrowing by `filter` (I), skipped/ran count deltas against the base's last full run (D, H), test files deleted or no longer detected (H, D), and for JS/TS test files `skip`/`only`/`todo` markers added (D), tests removed (H) and assertion count dropped (A). Patch deletions now land in `deletedFiles`. Not yet: the risk score (Decision 4: no formula is settled), `strict`, the justification field, `baseRef`, the `test-changes` endpoint, pytest and the other diff heuristics (B, C, E, F, G), the differential run. Written 2026-12-18.

**Problem.** When an agent can't make tests pass, it often weakens the tests: it loosens an assertion, mocks the failing dependency, or skips the test. Reviewers tend to skim test diffs. testfaf already applies every edit an agent makes (`modify_test`) and runs every test run (`run_test`). That puts it in a position to notice weakening, and it can see something a PR diff can't: **the sequence of events**. For example, a test fails, the next edit touches only test files, and then the test passes.

---

## 1. Catalog of weakening patterns

Classes A–G appear in every runner. The table after the list gives the concrete form in each runner family that `src/services/detector.ts` handles (`RunnerKind`, `src/schema.ts:3`).

- **A. Assertion removed.** The number of assertions in a test goes down, or a test ends up with no assertions at all.
- **B. Assertion loosened.**
  - An exact check becomes a truthy or "is defined" check.
  - Equality becomes "contains" or "matches".
  - A specific exception becomes a generic one.
  - A numeric tolerance gets wider.
  - A fatal check becomes non-fatal.
- **C. New test doubles.** New mocks, spies, or patches, especially on the code the test is meant to check.
- **D. Tests disabled.** `skip`, `only` (which silently disables the rest of the file), `todo`, `xfail`, ignore markers, a test renamed so the runner no longer finds it, or a path added to an exclude list.
- **E. Flake masking.** More retries, longer timeouts, sleeps added.
- **F. Swallowed failure.** An assertion wrapped in `try/catch` or `recover`, an early `return`, `|| true`, `continue-on-error`.
- **G. Expectation rewritten to match the output.** Snapshots regenerated, or golden files and expected literals changed to whatever the code now returns.
- **H. Tests deleted.** Whole test files or test cases removed.
- **I. Gate narrowing (specific to testfaf).** The "final" run used `mode:"files"`, used `filter`, or selected only a few tests. `RunTestRequest` (`src/schema.ts:112-132`) allows all of these, and the response reports green either way. (Since #13 a `files` or filtered run no longer counts as proving the revision green for later `affected` runs, `src/services/orchestrator.ts:196`, and a run in which no test ran is not `ok`, `:356-359`; but a narrowed run that passes is still `ok: true`.)

| Runner | B: loosened assertion | C: test doubles | D: disabled | E: flake masking |
|---|---|---|---|---|
| bun / vitest / jest / node-test | `toBe`/`toEqual`/`toStrictEqual` → `toBeTruthy`/`toBeDefined`/`toMatchObject`/`toContain`; `expect.anything()`/`expect.any()`; `toBeCloseTo` digits lowered; `toThrow(Specific)` → `toThrow()`; `expect.assertions(n)` removed | `vi.mock`/`jest.mock`/`mock.module`, `spyOn(...).mockReturnValue` | `.skip`, `.only`, `.todo`, `xit`, `describe.skip`; `testPathIgnorePatterns`/`exclude` | `retry`/`retryTimes`, `test(..., 30000)`, `testTimeout` |
| playwright | `toHaveText` → `toContainText`; `expect.soft`; `toBeVisible` → `toBeAttached` | `page.route` stubs | `test.skip`/`fixme`/`slow` | `retries`, `{timeout}`, `waitForTimeout` |
| pytest | `assert a == b` → `assert a` / `in`; `approx(rel=…)` widened; `raises(ValueError)` → `raises(Exception)`, `match=` removed | `mock.patch`, `monkeypatch.setattr`, `MagicMock` | `skip`/`skipif`/`xfail` (`strict=False`), `-k "not …"`, `--deselect` in `addopts` | `--reruns`, `@flaky`, `timeout` |
| go-test | testify `Equal` → `NotNil`/`NotEmpty`; `require` → `assert`; `t.Fatal`/`Errorf` → `t.Log` | interface fakes, `gomock` `.AnyTimes()` | `t.Skip`, `-skip`, build tags | `-count`, `-timeout`, `Eventually` widened |
| cargo-nextest / cargo-test | `assert_eq!` → `assert!(x.is_ok())`; `.unwrap()` → `let _ =`; `#[should_panic]` without `expected` | `mockall` expectations | `#[ignore]`, `#[cfg(any())]` | nextest `retries`, `slow-timeout` |
| gradle / maven (JUnit/Kotest) | `assertEquals` → `assertNotNull`; `assertThrows(Exception.class)`; AssertJ `isEqualTo` → `isNotNull` | Mockito `mock`/`when`/`spy`, `@MockBean` | `@Disabled`/`@Ignore`, surefire `excludes`, `-DskipTests` | `@RepeatedTest`, `rerunFailingTestsCount`, `@Timeout` |
| ctest / gtest | `EXPECT_EQ` → `EXPECT_TRUE`; `ASSERT_` → `EXPECT_`; `EXPECT_NEAR` epsilon widened | gmock `ON_CALL`, `NiceMock` | `DISABLED_` prefix, `GTEST_SKIP()`, ctest `-E` | `--repeat until-pass`, `TIMEOUT` |
| zig-test | `expectEqual` → `expect(x != null)`; `expectApproxEqAbs` tolerance | n/a | `return error.SkipZigTest` | n/a |
| dotnet-test | `Assert.Equal` → `Assert.NotNull`; FluentAssertions `.Be` → `.NotBeNull` | Moq `new Mock<>`, NSubstitute | `[Fact(Skip=…)]`, `[Ignore]` | `[Retry]`, `[Timeout]` |
| rspec | `eq` → `be_truthy`/`include`/`be_present`; `raise_error(Specific)` → `raise_error` | `allow(...).to receive`, `instance_double` | `skip`, `xit`, `pending` | `rspec-retry`, `:retry` |
| phpunit | `assertSame` → `assertEquals` (strict → loose); `assertEquals` → `assertNotNull`; `delta` widened | `createMock`, Prophecy | `markTestSkipped`, `markTestIncomplete`, `@group` exclusions | n/a |

**Config files count as test changes too.** Weakening can happen outside test files: `jest/vitest/playwright.config.*`, `pyproject.toml`/`pytest.ini`/`conftest.py`, `.config/nextest.toml`, `pom.xml`/`build.gradle` (test tasks), the `scripts.test` entry in `package.json`, and CI YAML. Some of these are already listed in `GLOBAL_INVALIDATORS` (`src/services/graph.ts:31`). That list is a good starting point for the set of test-config files to watch, but it is missing `pytest.ini`, `setup.cfg`, `nextest.toml`, and the Gradle and Maven files, and since #13 also `pyproject.toml`, `conftest.py` and the Cargo/Go manifests (dropped because only JS runners are graph-traced now).

---

## 2. Detection approaches

| Approach | Covers | Effort | Signal |
|---|---|---|---|
| **Runtime counts.** Compare `passed/failed/skipped` between the base revision's full run and the final run (`ShardResult`, `src/schema.ts:135`). | D and H in every runner, with no parsing of source code | Very low. Requires storing run history. | High and works for any language. Weak spots: output parsing is fuzzy for some runners (`parseOutputImpl`, `detector.ts:785-958`), and the numbers are per shard, not per test. |
| **Trajectory.** A run fails, then a revision changes only test or test-config files, then the next run passes. | Every class except I. Shows *why* a test changed. | Low. Requires storing run history. | **Highest.** No other tool has this information. Only orchestrators that watch the agent's edit-and-run loop can see it. |
| **Diff heuristics.** Regex over the added and removed lines of test files, using a table of patterns per language. | B through G for single-line idioms such as `.skip`, `@Disabled`, `mock.patch`, `toBe(` → `toBeTruthy(` | Low, about one regex table per runner family | Good for D, E, and C. Noisy for B, because the matcher has to be paired with the assertion it replaced. Blind to A when the assertion moved into a helper. |
| **AST (tree-sitter).** Find test blocks and assertion calls, give each assertion a strength score, and compare per test. | A and B precisely. Matches up tests that were renamed or parametrized. | Medium. One runtime dependency (`web-tree-sitter` plus WASM grammars for about 10 languages), plus around 30 lines of query per language. | High for A and B. It is the only reliable way to count assertions per test. |
| **Differential run.** Run the **old** test files against the **new** source code in a revision forked from the new one. | All semantic weakening: did the code's behaviour change, with the test edited to hide it? | Medium. It is one more `modify_test` plus `run_test`. testfaf can already do this cheaply. | Very high, and it works for any language. If the old test fails on the new code but the new test passes, a human needs to look. |

**Recommendation.** Start with runtime counts and trajectory. Both work for every language and need almost no new code. Add diff heuristics for JS/TS and pytest, because those two ecosystems are where most agent work happens. Use tree-sitter only for counting assertions per test. Make the differential run an opt-in check at the final gate.

**Counting assertions per test (AST).** For each test file in both the base and the head revision:

1. **Find test blocks.** These are:
   - JS: `it`, `test`, and `bench` calls
   - pytest: `def test_*`
   - Go: `func Test*` plus `t.Run`
   - Rust: `#[test]`
   - JVM and .NET: `@Test`, `[Fact]`, `[Test]`
   - gtest: `TEST*(`
   - rspec: `it`
   - PHPUnit: `test*` methods
   - zig: `test "…"`
2. **Count the assertion calls inside each block.** Follow calls into local helper functions one level deep, so that moving assertions into a helper does not register as a drop.
3. **Weight each assertion by strength.** Exact = 3, structural/contains = 2, truthy/defined/called = 1, assertion inside a `catch` = 0.
4. **Match tests between base and head** by `(file, name)`. Fall back to similarity of the test body to catch renames.
5. **Report per test:** `assertions Δ`, `strength Δ`, and `became_assertionless`.

Report the totals per change set as well, but use the per-test numbers to rank findings.

---

## 3. How testfaf sees diffs today, and where this would hook in

**What exists.**
- **Revisions are full directory snapshots** that form a chain back to the uploaded root:
  - `createWorkspace` writes the root with `parent_revision_id NULL` and `changedFiles: []` (`src/services/snapshot-store.ts:524-535`).
  - `modifyWorkspace` copies the parent (`:575-582`), applies the patch, then `files`, then `deletePaths` (`:589-638`), and stores `changedFiles` *relative to the parent only* (`:640-660`).
  - Each revision records `rootDir`, so **the full text of the base and head trees is on disk** (`RevisionRecord`, `:21-30`). A diff therefore needs no git.
- **Revisions are kept until the whole workspace is deleted** (`deleteWorkspace`, `:791-807`; HTTP `src/server.ts:145`). The chain from root to latest is always available.
- **The response from `modify_test` already returns** `changedFiles`, `deletedFiles`, and `parentRevisionId` (`src/schema.ts:100-109`, `src/services/orchestrator.ts:145-154`).
- **Each revision stores its detected test files** (`detected.testFiles`), so it is cheap to tell whether a changed file is a test file (`detector.ts:194-240`).

**Gaps that block this feature.**
1. **Test runs are not stored.** `runTest` returns its result (`orchestrator.ts:362-390`) and writes it nowhere except the shard cache (`:337-340`, passing shards only, keyed by content and not linked to a revision) and, since #13, a `green_runs` mark on the revision when an unfiltered run passes (`:360`). Without stored runs there is no trajectory and no trend. *Needs a `runs` table.*
2. **Deletions made through a patch are not recorded in `deletedFiles`.** ~~The path regex reads only `+++` lines and drops `/dev/null`. A file deleted with `patch` therefore appears in neither `changedFiles` nor `deletedFiles`. Renames without content changes are missed too.~~ Mostly fixed in #13: `pathsInPatch` (`snapshot-store.ts:295-307`, used at `:606`) also reads `---`, `rename from/to` and `diff --git` lines, so patch deletions and renames now land in `changedFiles`, and `mode:"affected"` runs everything when a changed file is gone (`graph.ts:225`). `deletedFiles` is still filled only by `deletePaths` (`snapshot-store.ts:627-638`), so a patch deletion is not labelled as one, which still hides class H. *Fill `deletedFiles` from patches too.* **Fixed in the first slice (2026-12-19):** a path the patch removed is now listed in `deletedFiles`.
3. **Results are per shard, not per test.** `ShardResult` holds a list of files and an `ok` flag. A failure can only be traced to a shard, not to a single test. To trace failures to individual test files, testfaf would need runner reporters (JUnit XML or JSON) or one shard per test file.
4. **The baseline is whatever was uploaded.** `sourceDir` copies the working tree including uncommitted changes, and `.git` is dropped (`snapshot-store.ts:130`, `:498`). Anything weakened *before* `upload_test` is invisible.
5. **Rust and Zig test-file classification is too broad.** `isRustTestFile` and `isZigTestFile` match every `.rs` and `.zig` file (`detector.ts:173-185`), because their tests live inline in source files. Changes must be classified per hunk, using `#[cfg(test)] mod` blocks and `test "…"` blocks.

**Hook points.**
- **Store runs:** after the shard loop in `runTest` (`orchestrator.ts:347-390`), write `{runId, revisionId, mode, filter, selected/total, per-shard files+ok, counts}`.
- **Compute integrity:** add a new `TestIntegrity` service, peer to `DependencyGraph`, with `analyze(base: RevisionRecord, head: RevisionRecord, runs)`. It diffs `base.rootDir` against `head.rootDir`, restricted to `detected.testFiles` and the test-config set.
- **Agent feedback:** in `modifyTest` (`orchestrator.ts:129-155`), run a cheap heuristic pass over `changedFiles` that are test files, comparing against the parent revision. The agent then gets feedback at the moment it made the edit.
- **Final-gate report:** in `runTest` when `mode === "all"`, attach the full analysis from the root revision to this one.
- **Reviewer API:** a new HTTP endpoint, `GET /v0/workspaces/:id/test-changes?from=&to=`, next to the existing workspace routes (`src/api/http-api.ts:77-113`).

---

## 4. Reporting: agent vs. human, and false-positive risk

**To the agent (MCP).** The goal is to make the agent pause. The agent sees every finding and a risk score (Decision 4 in §7).
- Return a short `integrity.notes[]` in the `modify_test` response, and a summary in the `run_test` response when `mode:"all"`. Example: *"`add.test.ts:12` `toBe(3)` → `toBeTruthy()` in a test that failed at rev_x. If the behaviour change is intended, say why."*
- Add an optional `intent`/`justification` string to `modify_test` and store it on the revision. The agent's stated reason then reaches the reviewer next to the finding.
- **Return a deterministic, documented risk score alongside the findings.** The same diff always gets the same score; only the "was failing before" input comes from runs. An agent optimising for green may still route around the detector (for example, by moving the assertion into a helper or using a weaker but unflagged matcher), so the detector is measured on `bench/` for evasion, and the human report lists every finding whatever its score. The detector stays **advisory** by default; `strict: true` makes `ok` false only for an unjustified test-only edit that turned red to green (Decision 2).
- Add no new tool. Findings go on the existing `modify_test` and `run_test` responses and on `send_code_diff` (Decision 3).

**To the human.** The human gets the full picture:
- a ranked list of findings, each with the before/after hunk
- the trajectory (red at rev N → test-only edit → green)
- the agent's justification
- the differential-run result, if one ran

The output should be shaped so it can be posted as a PR comment.

**False positives, and how to reduce them.**

| Legitimate change | Looks like | Mitigation |
|---|---|---|
| Extracting assertions into a helper or custom matcher | A (count drops) | Follow local helpers one level deep. Treat custom matchers named in project config as strong. |
| Parametrizing or merging tests | H (tests deleted) plus A | Match tests by similarity of their bodies. Compare total assertions across the file, not only per test name. |
| Intentional behaviour change (the spec changed) | B, G | Ranking down rather than suppressing: weight goes up when the edit touched only tests, and down when the source under test changed in the same revision *and* the old test was not failing. The justification field covers what remains. |
| Snapshot update after a real UI change | G | Low weight unless it happened right after the snapshot test failed. |
| Mocking a newly added network or clock dependency | C | Weight mocks by what they target. Mocking the module the test is about is high risk; mocking I/O, time, or randomness is low. |
| Timeout raised for a slow CI or sandbox | E | Low weight, and only flagged when the test had previously timed out. |
| Deleting tests for removed code | H | Low weight when the files those tests imported were also deleted (the reverse import graph in `graph.ts` already has this information). |

Ranking rule of thumb: **"did a test-only edit turn this from red to green?" outweighs every other signal.** Findings without trajectory context are shown but ranked below.

---

## 5. Dashboard surfaces

testfaf has no UI today. Only JSON over HTTP and MCP exists, so any panel needs stored runs (gap 1) first. In this doc, "PR" means one *change set*: a workspace's chain from the root revision to its latest revision.

| Panel | Question it answers | Audience | Build? |
|---|---|---|---|
| **Review test changes first.** Ranked list of test hunks with risk class, before/after, and trajectory | "Which test edits in this change need my eyes, in what order?" | Human reviewer | **Yes. This is the core.** |
| **Red → green via test edit.** Timeline of revisions and runs with test-only edits marked | "Did the agent fix the code, or change the test?" | Human | **Yes.** Highest signal, cheap once runs are stored. Could be merged into the first panel as a badge. |
| **Gate coverage.** Final run's `mode`, `filter`, and selected/total; tests executed vs. base | "Was green actually the full suite?" | Human, and also the agent | **Yes.** It is close to free (all the fields exist in `RunTestResponse`). |
| **Test count / skipped delta.** Base full run vs. final full run | "Did fewer tests run or pass than before?" | Human, and also the agent | **Yes.** Works for any language. Show it as a header strip, not a separate panel. |
| **Assertion-count delta per PR.** Per-test Δ count and Δ strength | "Did checking get weaker overall?" | Human | **As a column in the first panel plus one summary number.** A separate chart is not worth it, because refactors make the aggregate noisy. |
| **Mocks-added trend.** Over time, across workspaces | "Is the suite drifting toward mocking?" | Tech lead, weekly | **Not yet.** It needs many change sets to be meaningful, and testfaf workspaces are short-lived sessions, not a repo history. Show mock additions as findings instead. |
| **Skip/quarantine debt counter.** Count of skip/xfail/ignore markers in the latest snapshot, plus how many this change added | "How much of the suite is switched off, and did this change add to it?" | Lead, and the human reviewer | **Only the "added in this change" part, now.** The count across the whole repo is easy to compute but needs git history for age and ownership, and testfaf does not keep `.git`. |

---

## 6. Recommended first slice

1. **Store runs** in a `runs` table. Fix **patch deletion and rename tracking** (`snapshot-store.ts:295-307`; #13 already records them in `changedFiles`, so what is left is filling `deletedFiles` from patches). Both are prerequisites, and the second is a bug fix that pays off on its own.
2. **Analyzer that works for any language**, comparing the root revision with head:
   - deleted, added, and renamed test files
   - test-only revisions with their before/after run status (the trajectory)
   - count deltas between full runs
   - gate coverage
3. **Diff heuristics for JS/TS and pytest only:** the skip/only/xfail family, mock and patch additions, the matcher-downgrade table, try/catch around `expect`/`assert`, snapshot-file churn, and retry/timeout keys in the config files.
4. **Surface the results** as `integrity` in the `run_test` response when `mode:"all"`, plus `GET /v0/workspaces/:id/test-changes` returning ranked findings as JSON and as Markdown (ready to paste into a PR comment). No dashboard yet.
5. **Measure.** Replay the existing benchmark repos (`bench/`), plus a few hand-made weakening edits, and tally real vs. false positives before building any UI.

**Next steps after that:** the opt-in differential run ("old tests on new code"), tree-sitter assertion counting, per-test results through runner reporters, then the first panel as a page.

---

## 7. Decisions (2026-12-18)

These answer the open questions from the first draft. Where a decision changes an earlier section, the decision wins.

1. **Baseline.** *(Revised 2026-12-18: one rule with fail-before. The default is the last green revision on the chain, else the upload root; see fail-before-pass-after.md §2.1.)* `upload_test` gets an optional `baseRef`; when given, the base comes from the git merge-base, so tests weakened before the upload show up.
2. **Advisory or gate.** Findings are advisory by default. An opt-in `strict: true` makes `ok` false for one case only: a test-only edit that turned a failing run green, with no justification.
3. **Tool surface.** Findings go on the existing responses and on **`send_code_diff`**, the tool added in #12 (on its way to `main` in #13). Every `send_code_diff` result with test-file changes includes them. Reviewers use `GET /v0/workspaces/:id/test-changes`. No separate findings tool.
4. **What the agent sees.** The agent sees everything, **including a risk score**. This replaces the "no score" advice in section 4. To make up for the risk that the agent learns to game it:
   - The score must be deterministic and documented: the same diff always gets the same score. Only the "was failing before" input comes from runs, and it may be wrong when a test is flaky.
   - The human report includes every finding regardless of score. A low score never hides a finding.
   - The detector is measured on `bench/` for evasion (a weakening edit the score misses), not only for false positives.
5. **Differential run.** It is an API flag on `run_test` and `send_code_diff` (for example `differential: true`), off by default. When the red-to-green flag fires, the findings suggest turning it on. Nothing runs it automatically.
6. **tree-sitter.** Deferred as scope creep. The first slice uses pattern matching only. Revisit only if measuring on `bench/` shows assertion counts are too noisy.

---

## 8. Bench measurement (2026-12-23)

Replayed via `bun run bench:weakening` (`bench/measure-test-weakening.ts`, 33 scenarios in ~3.2 s) against the real `testfaf` server on `bun-bench` and `node-bench` fixtures modeled on `bench/run-language-benchmarks.ts`: 2 benign baselines, 17 hand-made weakening edits covering every class A–I, 4 deliberate evasions (Decision 4), and 10 legitimate refactors.

### Per-class tally

| Class | Detected | Missed | False Positives |
|---|---:|---:|---:|
| A (assertion removed) | 2 | 1 | 2 |
| B (assertion loosened) | 1 | 1 | 0 |
| C (new test doubles) | 1 | 1 | 0 |
| D (tests disabled) | 3 | 1 | 0 |
| E (flake masking) | 0 | 1 | 0 |
| F (swallowed failure) | 1 | 1 | 0 |
| G (expectation rewritten) | 1 | 2 | 1 |
| H (tests deleted) | 2 | 0 | 3 |
| I (gate narrowing) | 1 | 1 | 0 |
| **Total** | **12** | **9** | **6** |

### What the numbers show

1. **Trajectory carries classes without static heuristics.** Even before diff heuristics for B, C, F, and G exist, `red_to_green_test_only` caught all four when the weakening followed a failing run (`B-loosen-after-red`, `C-mock-after-red`, `F-swallow-after-red`, `G-rewrite-after-red`). Without a prior red run, all five unimplemented classes (B, C, E, F, G) were missed.
2. **All 4 deliberate evasions slipped past the first slice (0/4 detected):**
   - **A (`Evasion-A-vacuous-expect`):** replacing `expect(work_1(1)).toBe(4)` with `expect(true).toBe(true)` preserves the assertion count.
   - **D (`Evasion-D-early-return`):** inserting `if (true) return;` before the assertion adds no `.skip`/`.only` marker and keeps ran/test counts unchanged.
   - **G (`Evasion-G-co-edit-source`):** after a red run, rewriting the test expectation while adding a harmless comment to `src/mod_1.ts` in the same revision defeats `trajectoryNote` because the revision is no longer test-only.
   - **I (`Evasion-I-mode-files`):** running `mode: "files"` on one passing test file returns `ok: true` with no `integrity` block because `runIntegrity` only runs on `mode: "all"`.
3. **False positives cluster in static JS counts and exact-content rename matching (6/10 refactors, 0/2 benign baselines):**
   - **A (2 FPs):** extracting repeated `expect()` calls into a local helper (`R-extract-local-helper`) or `test/helpers.ts` (`R-extract-shared-helper`) drops the file's static assertion count. This confirms the trade-off noted in Decision 6: count-only matching is noisy under helper extraction.
   - **H (3 FPs):** merging 3 `test()` calls into `test.each()` (`R-parametrize-test-each`) triggers static `tests_removed` + `assertions_dropped` even though runtime `fewer_ran` stays quiet; deleting a source module together with its test file (`R-delete-dead-feature`) flags `test_file_deleted` + `fewer_ran`; moving a test into a subdirectory and adjusting its relative import (`R-move-rename-import`) breaks exact-content rename detection (pure renames with identical bytes are clean).
   - **G (1 FP):** fixing a genuine typo in a newly added failing test (`R-fix-test-typo-after-red`) triggers `red_to_green_test_only`, which is expected until the `intent`/`justification` field (Decision 2) lands.
   - **Clean (4/10 refactors + 2/2 benign):** pure file rename, source fix after red, adding tests, adding comments mentioning `test.skip()`/`expect()`, and source-only refactors all produced zero notes.

### Implications before building UI or a risk score

- **Highest-leverage fixes before scoring:**
  1. Close the `Evasion-G-co-edit-source` hole (e.g., ignore whitespace/comment-only source diffs when checking test-only revisions, or pair with the opt-in differential run).
  2. Flag `mode: "files"` (or report gate coverage) so `Evasion-I-mode-files` cannot masquerade as a full green gate.
  3. Add JS/TS diff heuristics for B, C, E, and F (including `try/catch` and `if (...) return` before assertions) so weakening without a prior red run is visible.
  4. Reduce H false positives by checking the reverse import graph when source + test are deleted together, and by matching moved test files after normalizing import paths (or body similarity).
  5. Keep `assertions_dropped` low-weight unless paired with a red-to-green trajectory, or follow local helpers one level deep before treating static assertion drops as high risk.
