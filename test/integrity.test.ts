import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { compareTestFiles, countJsTest, isTestSupport, trajectoryResult } from "../src/services/integrity.ts";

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

test("trajectoryResult carries intent and marks justified only when every test-only edit has intent", () => {
  const redRun = {
    runId: "run_red",
    workspaceId: "ws_1",
    revisionId: "rev_1",
    snapshotHash: "h1",
    runner: "bun" as const,
    mode: "all" as const,
    isolation: "process" as const,
    filtered: false,
    ok: false,
    coverage: "full" as const,
    reason: "all",
    selected: ["test/a.test.ts"],
    escaped: [],
    totalTests: 1,
    passed: 0,
    failed: 1,
    skipped: 0,
    startedAt: "2026-12-23T00:00:00.000Z",
    finishedAt: "2026-12-23T00:00:01.000Z",
  };
  const tests = new Set(["test/a.test.ts"]);

  const unjustified = trajectoryResult([
    { revisionId: "rev_2", changedFiles: ["test/a.test.ts"], testFiles: tests, runs: [] },
    { revisionId: "rev_1", changedFiles: ["src/a.ts"], testFiles: tests, runs: [redRun] },
  ]);
  expect(unjustified?.justified).toBe(false);
  expect(unjustified?.note.code).toBe("red_to_green_test_only");
  expect(unjustified?.note.intent).toBeUndefined();

  const justified = trajectoryResult([
    { revisionId: "rev_2", changedFiles: ["test/a.test.ts"], testFiles: tests, runs: [], intent: "Spec updated" },
    { revisionId: "rev_1", changedFiles: ["src/a.ts"], testFiles: tests, runs: [redRun] },
  ]);
  expect(justified?.justified).toBe(true);
  expect(justified?.note.intent).toBe("Spec updated");

  // Two test-only edits after red: only justified when both carry an intent.
  const partial = trajectoryResult([
    { revisionId: "rev_3", changedFiles: ["test/a.test.ts"], testFiles: tests, runs: [] },
    { revisionId: "rev_2", changedFiles: ["test/a.test.ts"], testFiles: tests, runs: [], intent: "First tweak" },
    { revisionId: "rev_1", changedFiles: ["src/a.ts"], testFiles: tests, runs: [redRun] },
  ]);
  expect(partial?.justified).toBe(false);
  expect(partial?.note.intent).toBe("First tweak");

  const both = trajectoryResult([
    { revisionId: "rev_3", changedFiles: ["test/a.test.ts"], testFiles: tests, runs: [], intent: "Second tweak" },
    { revisionId: "rev_2", changedFiles: ["test/a.test.ts"], testFiles: tests, runs: [], intent: "First tweak" },
    { revisionId: "rev_1", changedFiles: ["src/a.ts"], testFiles: tests, runs: [redRun] },
  ]);
  expect(both?.justified).toBe(true);
  expect(both?.note.intent).toBe("First tweak; Second tweak");
});
