import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import {
  compareTestFiles,
  countJsTest,
  countPyConfig,
  countPyTest,
  isTestSupport,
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

test("counts pytest skips, mocks, broad raises, match=, approx tolerance, and retries", () => {
  const src = `
import pytest
@pytest.mark.skip(reason="broken")
def test_a():
    assert 1 == 1

@pytest.mark.xfail
def test_b():
    with pytest.raises(Exception):
        do_thing()

@pytest.mark.xfail(strict=True)
def test_strict_xfail():
    with pytest.raises(ValueError, match="bad"):
        do_thing()

@flaky(max_runs=3)
def test_mocked(monkeypatch):
    monkeypatch.setattr("mod.fn", lambda: 1)
    assert val == pytest.approx(1.0, rel=0.05)

# @pytest.mark.skip — commented out, ignored
`;
  expect(countPyTest(src)).toEqual({
    tests: 4,
    disabled: 2,
    assertions: 4,
    mocks: 1,
    broadRaises: 1,
    raisesWithMatch: 1,
    maxApproxTol: 0.05,
    retriesOrTimeouts: 1,
  });
});

test("flags pytest test-file and config weakening between two trees", () => {
  const baseDir = tree("py-base", {
    "tests/test_app.py": `
def test_calc():
    with pytest.raises(ValueError, match="invalid"):
        parse("bad")
    assert compute() == pytest.approx(1.0, abs=1e-6)
`,
    "pyproject.toml": `[tool.pytest.ini_options]\naddopts = "-q"\n`,
  });
  const headDir = tree("py-head", {
    "tests/test_app.py": `
@pytest.mark.skipif(True, reason="later")
@flaky
def test_calc(monkeypatch):
    monkeypatch.setattr("app.parse", lambda x: None)
    with pytest.raises(Exception):
        parse("bad")
    assert compute() == pytest.approx(1.0, abs=float("inf"))
`,
    "pyproject.toml": `[tool.pytest.ini_options]\naddopts = "-q -k 'not slow' --deselect tests/test_a.py --reruns 3"\ntimeout = 60\n`,
  });
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(["tests/test_app.py"]),
    headTests: new Set(["tests/test_app.py"]),
    paths: ["tests/test_app.py", "pyproject.toml"],
    baseRevisionId: "rev_base",
  });
  const codes = notes.map((n) => [n.code, n.pattern, n.file]);
  expect(codes).toContainEqual(["gate_narrowed", "H", "pyproject.toml"]);
  expect(codes).toContainEqual(["gate_narrowed", "I", "pyproject.toml"]);
  expect(codes).toContainEqual(["assertions_dropped", "A", "tests/test_app.py"]);
  expect(codes).toContainEqual(["tests_disabled", "D", "tests/test_app.py"]);
  expect(codes).toContainEqual(["gate_narrowed", "I", "tests/test_app.py"]);
  expect(countPyConfig(`[tool.pytest.ini_options]\nnorecursedirs = ["tests/slow"]\n`)).toEqual({
    narrowedFlags: 1,
    retriesOrTimeouts: 0,
  });
});
