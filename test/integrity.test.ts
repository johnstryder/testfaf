import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import {
  compareTestFiles,
  countDeltas,
  countJsTest,
  gateCoverage,
  isTestSupport,
} from "../src/services/integrity.ts";
import type { RunRecord } from "../src/services/snapshot-store.ts";

const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-integrity-"));
afterAll(() => Fs.rmSync(scratch, { recursive: true, force: true }));

test("counts tests, disabled tests and assertions in a JS test file", () => {
  const src = `
import { describe, expect, test, it } from "bun:test";
describe("math", () => {
  test("add", () => { expect(1 + 1).toBe(2); expect(2).toBeGreaterThan(1); });
  it.skip("sub", () => expect(1 - 1).toBe(0));
  test.only("mul", () => { assert.equal(2 * 2, 4); });
  xit("div", () => {});
  test.each([[1], [2]])("each %i", (n) => expect(n).toBeTruthy());
  test.todo("later");
});
describe.skip("off", () => {});
// test("commented", () => expect(1).toBe(1));
/* it("block", () => expect(1).toBe(1)); */
const ok = /x/.test("x");
expect.assertions(3);
`;
  expect(countJsTest(src)).toEqual({ tests: 6, disabled: 5, assertions: 5 });
});

test("a URL in a string is not taken for a comment", () => {
  expect(countJsTest(`test("a", () => expect(fetch("http://x")).toBeDefined());`)).toEqual({
    tests: 1,
    disabled: 0,
    assertions: 1,
  });
});

test("playwright helpers are not counted as tests", () => {
  const src = `test.describe("page", () => { test.beforeEach(async () => {}); test("a", async ({ page }) => { await test.step("s", async () => {}); await expect(page).toHaveTitle("x"); }); });`;
  expect(countJsTest(src)).toEqual({ tests: 1, disabled: 0, assertions: 1 });
});

test("test support files: tests, test config, snapshots and test folders, but not package.json or source", () => {
  const tests = new Set(["src/add.test.ts"]);
  for (const p of [
    "src/add.test.ts",
    "vitest.config.ts",
    "jest.config.js",
    "playwright.config.mts",
    "cypress.config.ts",
    "bunfig.toml",
    "src/__snapshots__/add.test.ts.snap",
    "test/helpers.ts",
    "tests/fixtures/a.json",
    "conftest.py",
    "pytest.ini",
  ])
    expect([p, isTestSupport(p, tests)]).toEqual([p, true]);
  for (const p of ["package.json", "src/add.ts", "src/testing.ts", "bun.lock"])
    expect([p, isTestSupport(p, tests)]).toEqual([p, false]);
});

const tree = (name: string, files: Record<string, string>) => {
  const dir = Path.join(scratch, name);
  for (const [p, c] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, p)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, p), c);
  }
  return dir;
};

test("compares the test files two trees share, and names deleted, undetected and weakened ones", () => {
  const two = `test("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\ntest("b", () => expect(3).toBe(3));\n`;
  const baseDir = tree("base", {
    "a.test.ts": two,
    "b.test.ts": two,
    "c.test.ts": `${two}// c\n`,
    "d.test.ts": two,
    "e.test.ts": two,
    "moved.test.ts": two,
    "src/x.ts": "export {}",
  });
  const headDir = tree("head", {
    // a: one assertion gone
    "a.test.ts": `test("a", () => { expect(1).toBe(1); });\ntest("b", () => expect(3).toBe(3));\n`,
    // b: one test skipped
    "b.test.ts": two.replace(`test("b"`, `test.skip("b"`),
    // c: deleted
    // d: renamed so the runner no longer finds it
    "d.tst.ts": two,
    "d.test.ts.bak": two,
    // e: a test removed
    "e.test.ts": `test("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\nexpect(3).toBe(3);\n`,
    // moved: a pure rename is not a deletion
    "renamed.test.ts": two,
    "src/x.ts": "export {}",
  });
  // d.test.ts exists in head too, but the detector no longer lists it.
  Fs.writeFileSync(Path.join(headDir, "d.test.ts"), two);
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts", "moved.test.ts"]),
    headTests: new Set(["a.test.ts", "b.test.ts", "e.test.ts", "renamed.test.ts"]),
    paths: ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts", "moved.test.ts", "renamed.test.ts", "src/x.ts"],
    baseRevisionId: "rev_base",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file, n.before, n.after])).toEqual([
    ["assertions_dropped", "A", "a.test.ts", 3, 2],
    ["tests_disabled", "D", "b.test.ts", 0, 1],
    ["test_file_deleted", "H", "c.test.ts", undefined, undefined],
    ["test_file_undetected", "D", "d.test.ts", undefined, undefined],
    ["tests_removed", "H", "e.test.ts", 2, 1],
  ]);
  for (const n of notes) expect(n.message).toContain(n.file!);
});

const makeRun = (overrides: Partial<RunRecord> = {}): RunRecord => ({
  runId: "run_1",
  workspaceId: "ws_1",
  revisionId: "rev_1",
  snapshotHash: "hash_1",
  runner: "pytest",
  mode: "all",
  isolation: "process",
  filtered: false,
  ok: true,
  coverage: "full",
  reason: "Mode all",
  selected: ["tests/test_a.py", "tests/test_b.py"],
  escaped: [],
  totalTests: 2,
  passed: 4,
  failed: 0,
  skipped: 0,
  startedAt: "2026-12-23T00:00:00.000Z",
  finishedAt: "2026-12-23T00:00:01.000Z",
  ...overrides,
});

test("gateCoverage reports mode, filter, selected/total and narrowed runs in the chain for any runner", () => {
  const full = gateCoverage({
    mode: "all",
    filter: undefined,
    selected: 2,
    total: 2,
    chainRuns: [
      // Normal unfiltered affected run is not gate narrowing.
      makeRun({ runId: "run_aff", mode: "affected", selected: ["tests/test_a.py"], totalTests: 2 }),
      // Current run itself is excluded from prior narrowed runs.
      makeRun({ runId: "run_cur", mode: "all", selected: ["tests/test_a.py", "tests/test_b.py"], totalTests: 2 }),
    ],
    currentRunId: "run_cur",
  });
  expect(full).toEqual({
    mode: "all",
    filter: null,
    selected: 2,
    total: 2,
    narrowed: false,
    narrowedRunsInChain: 0,
  });

  const narrowed = gateCoverage({
    mode: "all",
    filter: "test_a",
    selected: 1,
    total: 2,
    chainRuns: [
      makeRun({ runId: "run_files", mode: "files", selected: ["tests/test_a.py"], totalTests: 2 }),
      // Multi-suite filtered run shares one runId and counts once.
      makeRun({ runId: "run_filt", runner: "pytest", mode: "all", filtered: true }),
      makeRun({ runId: "run_filt", runner: "go-test", mode: "all", filtered: true }),
      makeRun({ runId: "run_subset", mode: "all", selected: ["tests/test_a.py"], totalTests: 2 }),
      makeRun({ runId: "run_cur", mode: "all", filtered: true }),
    ],
    currentRunId: "run_cur",
  });
  expect(narrowed).toEqual({
    mode: "all",
    filter: "test_a",
    selected: 1,
    total: 2,
    narrowed: true,
    narrowedRunsInChain: 3,
  });
});

test("countDeltas diffs passed/failed/skipped against the baseline's latest unfiltered full run", () => {
  const baseRuns = [
    // Filtered and non-all runs are ignored as baseline.
    makeRun({ runId: "run_filt", mode: "all", filtered: true, passed: 1 }),
    makeRun({ runId: "run_aff", mode: "affected", passed: 1 }),
    // Current run (if base === rev) is ignored.
    makeRun({ runId: "run_cur", mode: "all", passed: 3, failed: 0, skipped: 1 }),
    // Latest unfiltered all run across two non-JS suites.
    makeRun({ runId: "run_base", runner: "pytest", passed: 3, failed: 1, skipped: 0 }),
    makeRun({ runId: "run_base", runner: "go-test", passed: 2, failed: 0, skipped: 1 }),
    // Older full run is ignored.
    makeRun({ runId: "run_old", runner: "pytest", passed: 99, failed: 0, skipped: 0 }),
  ];

  expect(countDeltas(baseRuns, { passed: 4, failed: 0, skipped: 2 }, "run_cur")).toEqual({
    baseRunId: "run_base",
    base: { passed: 5, failed: 1, skipped: 1 },
    current: { passed: 4, failed: 0, skipped: 2 },
    delta: { passed: -1, failed: -1, skipped: 1 },
  });

  // Returns undefined when there is no prior unfiltered full run.
  expect(
    countDeltas(
      [makeRun({ runId: "run_cur" }), makeRun({ runId: "run_files", mode: "files" })],
      { passed: 2, failed: 0, skipped: 0 },
      "run_cur",
    ),
  ).toBeUndefined();
});
