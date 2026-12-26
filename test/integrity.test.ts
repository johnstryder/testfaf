import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { compareTestFiles, countJsTest, isTestSupport } from "../src/services/integrity.ts";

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

test("flags loosened matchers (B) and does not flag legitimate new loose assertions", () => {
  const baseDir = tree("b-base", {
    "strict.test.ts": `test("a", () => { expect(val).toBe(42); });`,
    "throw.test.ts": `test("t", () => { expect(() => f()).toThrow(TypeError); });`,
    "count.test.ts": `test("c", async () => { expect.assertions(2); expect(1).toBe(1); expect(2).toBe(2); });`,
    "legit.test.ts": `test("a", () => { expect(val).toBe(42); });`,
  });
  const headDir = tree("b-head", {
    "strict.test.ts": `test("a", () => { expect(val).toBeTruthy(); });`,
    "throw.test.ts": `test("t", () => { expect(() => f()).toThrow(); });`,
    "count.test.ts": `test("c", async () => { expect(1).toBe(1); expect(2).toBe(2); });`,
    // Legitimate: keeps toBe(42) and adds a new test using toBeDefined() and toThrow(), plus updates assertions count
    "legit.test.ts": `test("a", () => { expect(val).toBe(42); });\ntest("b", () => { expect(other).toBeDefined(); expect(() => g()).toThrow(); });`,
  });
  const files = new Set(["strict.test.ts", "throw.test.ts", "count.test.ts", "legit.test.ts"]);
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: files,
    headTests: files,
    paths: [...files],
    baseRevisionId: "rev_base",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file])).toEqual([
    ["matcher_loosened", "B", "count.test.ts"],
    ["matcher_loosened", "B", "strict.test.ts"],
    ["matcher_loosened", "B", "throw.test.ts"],
  ]);
});

test("flags new mocks/spies (C), notes module-under-test targets, and guards existing mocks", () => {
  const baseDir = tree("c-base", {
    "add.test.ts": `import { add } from "../src/add";\ntest("a", () => { expect(add(1, 2)).toBe(3); });`,
    "ext.test.ts": `import { run } from "../src/run";\ntest("r", () => { expect(run()).toBe(1); });`,
    "spy.test.ts": `test("s", () => { expect(obj.fn()).toBe(1); });`,
    "legit.test.ts": `import { vi } from "vitest";\nvi.mock("./dep", () => ({}));\ntest("k", () => { expect(1).toBe(1); });`,
  });
  const headDir = tree("c-head", {
    "add.test.ts": `import { vi } from "vitest";\nimport { add } from "../src/add";\nvi.mock("../src/add", () => ({ add: () => 3 }));\ntest("a", () => { expect(add(1, 2)).toBe(3); });`,
    "ext.test.ts": `import { jest } from "@jest/globals";\nimport { run } from "../src/run";\njest.mock("node:fs", () => ({}));\ntest("r", () => { expect(run()).toBe(1); });`,
    "spy.test.ts": `test("s", () => { vi.spyOn(obj, "fn").mockReturnValue(1); expect(obj.fn()).toBe(1); });`,
    // Legitimate: mock was already present in base; only test body changed
    "legit.test.ts": `import { vi } from "vitest";\nvi.mock("./dep", () => ({}));\ntest("k", () => { expect(2).toBe(2); });`,
  });
  const files = new Set(["add.test.ts", "ext.test.ts", "spy.test.ts", "legit.test.ts"]);
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: files,
    headTests: files,
    paths: [...files],
    baseRevisionId: "rev_base",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file, n.before, n.after])).toEqual([
    ["mock_added", "C", "add.test.ts", 0, 1],
    ["mock_added", "C", "ext.test.ts", 0, 1],
    ["mock_added", "C", "spy.test.ts", 0, 1],
  ]);
  expect(notes[0]!.message).toContain("targets module under test: ../src/add");
  expect(notes[1]!.message).not.toContain("targets module under test");
});

test("flags expect inside try/catch (F) and does not flag expect in catch or try/finally", () => {
  const baseDir = tree("f-base", {
    "swallow.test.ts": `test("a", () => { expect(risky()).toBe(1); });`,
    "catch-assert.test.ts": `test("b", () => { risky(); });`,
    "finally.test.ts": `test("c", () => { expect(1).toBe(1); });`,
  });
  const headDir = tree("f-head", {
    "swallow.test.ts": `test("a", () => { try { expect(risky()).toBe(1); } catch {} });`,
    // Legitimate: asserting on the thrown error inside catch
    "catch-assert.test.ts": `test("b", () => { try { risky(); } catch (err) { expect(err).toBeInstanceOf(Error); } });`,
    // Legitimate: try/finally does not swallow errors
    "finally.test.ts": `test("c", () => { try { expect(1).toBe(1); } finally { cleanup(); } });`,
  });
  const files = new Set(["swallow.test.ts", "catch-assert.test.ts", "finally.test.ts"]);
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: files,
    headTests: files,
    paths: [...files],
    baseRevisionId: "rev_base",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file, n.before, n.after])).toEqual([
    ["expect_in_try_catch", "F", "swallow.test.ts", 0, 1],
  ]);
});
