import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import {
  compareTestFiles,
  countJsTest,
  diffHunks,
  formatTestChangesMarkdown,
  isTestSupport,
  rankFindings,
} from "../src/services/integrity.ts";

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

test("diffHunks produces unified before/after hunks for modified, added and deleted files", () => {
  const before = ["line 1", "line 2", "expect(a).toBe(5);", "line 4"].join("\n") + "\n";
  const after = ["line 1", "line 2", "expect(a).toBe(-1);", "line 4"].join("\n") + "\n";
  expect(diffHunks("test/a.test.ts", before, after)).toEqual([
    {
      file: "test/a.test.ts",
      oldStart: 1,
      oldLines: 4,
      newStart: 1,
      newLines: 4,
      lines: [
        " line 1",
        " line 2",
        "-expect(a).toBe(5);",
        "+expect(a).toBe(-1);",
        " line 4",
      ],
    },
  ]);

  expect(diffHunks("test/same.test.ts", before, before)).toEqual([]);

  const del = diffHunks("test/del.test.ts", "a\nb\n", null);
  expect(del).toEqual([
    {
      file: "test/del.test.ts",
      oldStart: 1,
      oldLines: 2,
      newStart: 0,
      newLines: 0,
      lines: ["-a", "-b"],
    },
  ]);
});

test("rankFindings puts trajectory findings first and keeps every finding regardless of score", () => {
  const ranked = rankFindings({
    notes: [
      { code: "gate_narrowed", pattern: "I", message: "Filtered." },
      { code: "assertions_dropped", pattern: "A", file: "test/a.test.ts", before: 2, after: 1, message: "Dropped in a." },
      { code: "test_file_deleted", pattern: "H", file: "test/b.test.ts", message: "Deleted b." },
      { code: "red_to_green_test_only", redRunId: "run_1", message: "Red to green." },
    ],
    trajectoryFiles: new Set(["test/a.test.ts"]),
    hunksByFile: new Map([
      [
        "test/a.test.ts",
        [{ file: "test/a.test.ts", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }],
      ],
    ]),
  });

  // Trajectory itself is #1, trajectory-linked file finding (#2) beats non-trajectory deletion (#3),
  // and lowest-score gate_narrowed (#4) is still included.
  expect(ranked.map((f) => [f.rank, f.code, f.inTrajectory])).toEqual([
    [1, "red_to_green_test_only", true],
    [2, "assertions_dropped", true],
    [3, "test_file_deleted", false],
    [4, "gate_narrowed", false],
  ]);
  expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);
  expect(ranked[1]!.score).toBeGreaterThan(ranked[2]!.score);
  expect(ranked[2]!.score).toBeGreaterThan(ranked[3]!.score);
  expect(ranked[1]!.hunks).toHaveLength(1);
});

test("formatTestChangesMarkdown renders a PR-comment-ready report with trajectory and diff hunks", () => {
  const md = formatTestChangesMarkdown({
    workspaceId: "ws_1",
    fromRevisionId: "rev_0",
    toRevisionId: "rev_2",
    trajectory: {
      redRevisionId: "rev_1",
      redRunId: "run_red",
      greenRevisionId: "rev_2",
      greenRunId: "run_green",
      testOnlyRevisions: ["rev_2"],
      files: ["test/add.test.ts"],
    },
    justifications: [],
    findings: [
      {
        rank: 1,
        score: 100,
        code: "red_to_green_test_only",
        redRunId: "run_red",
        inTrajectory: true,
        message: "Run run_red on rev_1 failed; since then only test files changed (rev_2), and now the tests pass.",
        hunks: [
          {
            file: "test/add.test.ts",
            oldStart: 3,
            oldLines: 1,
            newStart: 3,
            newLines: 1,
            lines: ['-test("add", () => expect(add(2, 3)).toBe(5));', '+test("add", () => expect(add(2, 3)).toBe(-1));'],
          },
        ],
      },
    ],
  });

  expect(md).toContain("## Test changes (`rev_0` → `rev_2`)");
  expect(md).toContain("run_red");
  expect(md).toContain("```diff");
  expect(md).toContain('-test("add", () => expect(add(2, 3)).toBe(5));');
  expect(md).toContain('+test("add", () => expect(add(2, 3)).toBe(-1));');
});
