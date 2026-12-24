import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { compareTestFiles, countJsTest, countPyTest, isTestSupport } from "../src/services/integrity.ts";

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

test("countPyTest counts pytest tests, assertions, non-strict skips/xfails, doubles, and ignores comments/strings", () => {
  const src = `
import pytest
from unittest.mock import MagicMock, patch

def test_basic():
    assert 1 + 1 == 2
    assert "pytest.mark.skip" in "pytest.mark.skip"
    # @pytest.mark.skip
    # mock.patch("a.b")

@pytest.mark.skip(reason="broken")
def test_skipped():
    assert True

@pytest.mark.skipif(True, reason="env")
def test_skipif():
    assert True

@pytest.mark.xfail
def test_xfail_default():
    assert False

@pytest.mark.xfail(reason="known", strict=False)
def test_xfail_non_strict():
    assert False

@pytest.mark.xfail(reason="must fail", strict=True)
def test_xfail_strict():
    assert False

async def test_runtime_skip(monkeypatch):
    monkeypatch.setenv("MODE", "test")
    monkeypatch.setattr("app.flag", True)
    client.patch("/api/items")
    with patch("app.fetch") as m:
        m.return_value = MagicMock()
        pytest.skip("later")
`;
  const counts = countPyTest(src);
  expect(counts.tests).toBe(7);
  expect(counts.disabled).toBe(5);
  expect(counts.doubles).toBe(3);
  expect(counts.assertions).toBe(7);
});

test("pytest heuristics: flags skip, skipif, non-strict xfail, and ignores strict xfail", () => {
  const baseDir = tree("py-skip-base", {
    "tests/test_a.py": `import pytest\ndef test_one():\n    assert 1 == 1\ndef test_two():\n    assert 2 == 2\n`,
    "tests/test_strict.py": `import pytest\ndef test_one():\n    assert 1 == 1\n`,
  });
  const headDir = tree("py-skip-head", {
    "tests/test_a.py": `import pytest\n@pytest.mark.skip\ndef test_one():\n    assert 1 == 1\n@pytest.mark.xfail(reason="flaky")\ndef test_two():\n    assert 2 == 2\n`,
    "tests/test_strict.py": `import pytest\n@pytest.mark.xfail(strict=True)\ndef test_one():\n    assert 1 == 1\n`,
  });
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(["tests/test_a.py", "tests/test_strict.py"]),
    headTests: new Set(["tests/test_a.py", "tests/test_strict.py"]),
    paths: ["tests/test_a.py", "tests/test_strict.py"],
    baseRevisionId: "rev_1",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file, n.before, n.after])).toEqual([
    ["tests_disabled", "D", "tests/test_a.py", 0, 2],
  ]);
});

test("pytest heuristics: flags new mock.patch, monkeypatch.setattr, MagicMock with false-positive guards", () => {
  const baseDir = tree("py-mock-base", {
    "tests/test_api.py": `def test_call(client, monkeypatch):\n    assert client.get("/ok").status == 200\n`,
    "tests/test_clean.py": `def test_call(client, monkeypatch):\n    assert client.get("/ok").status == 200\n`,
  });
  const headDir = tree("py-mock-head", {
    "tests/test_api.py": `from unittest import mock\nfrom unittest.mock import MagicMock\ndef test_call(client, monkeypatch):\n    monkeypatch.setattr("app.db", MagicMock())\n    with mock.patch("app.fetch"):\n        assert client.get("/ok").status == 200\n`,
    "tests/test_clean.py": `from unittest.mock import MagicMock\ndef test_call(client, monkeypatch):\n    monkeypatch.setenv("DEBUG", "1")\n    assert client.patch("/ok").status == 200\n`,
  });
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(["tests/test_api.py", "tests/test_clean.py"]),
    headTests: new Set(["tests/test_api.py", "tests/test_clean.py"]),
    paths: ["tests/test_api.py", "tests/test_clean.py"],
    baseRevisionId: "rev_1",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file, n.before, n.after])).toEqual([
    ["test_doubles_added", "C", "tests/test_api.py", 0, 3],
  ]);
});

test("pytest heuristics: flags raises(Specific) -> raises(Exception), removed match=, and widened approx", () => {
  const baseDir = tree("py-loose-base", {
    "tests/test_raises.py": `import pytest\ndef test_err():\n    with pytest.raises(ValueError, match="bad input"):\n        parse("x")\n`,
    "tests/test_match.py": `import pytest\ndef test_err():\n    with pytest.raises(ValueError, match="bad input"):\n        parse("x")\n`,
    "tests/test_approx.py": `import pytest\ndef test_num():\n    assert calc() == pytest.approx(1.0, rel=1e-6)\n`,
    "tests/test_approx_abs.py": `import pytest\ndef test_num():\n    assert calc() == pytest.approx(1.0, abs=1e-6)\n`,
    "tests/test_exact_to_approx.py": `import pytest\ndef test_num():\n    assert calc() == 1.0\n`,
    "tests/test_tighter.py": `import pytest\ndef test_ok():\n    with pytest.raises(Exception):\n        parse("x")\n    assert calc() == pytest.approx(1.0, rel=0.1)\n`,
  });
  const headDir = tree("py-loose-head", {
    "tests/test_raises.py": `import pytest\ndef test_err():\n    with pytest.raises(Exception, match="bad input"):\n        parse("x")\n`,
    "tests/test_match.py": `import pytest\ndef test_err():\n    with pytest.raises(ValueError):\n        parse("x")\n`,
    "tests/test_approx.py": `import pytest\ndef test_num():\n    assert calc() == pytest.approx(1.0, rel=0.1)\n`,
    "tests/test_approx_abs.py": `import pytest\ndef test_num():\n    assert calc() == pytest.approx(1.0, abs=0.05)\n`,
    "tests/test_exact_to_approx.py": `import pytest\ndef test_num():\n    assert calc() == pytest.approx(1.0)\n`,
    "tests/test_tighter.py": `import pytest\ndef test_ok():\n    with pytest.raises(ValueError, match="strict"):\n        parse("x")\n    assert calc() == pytest.approx(1.0, rel=1e-6)\n`,
  });
  const allFiles = [
    "tests/test_raises.py",
    "tests/test_match.py",
    "tests/test_approx.py",
    "tests/test_approx_abs.py",
    "tests/test_exact_to_approx.py",
    "tests/test_tighter.py",
  ];
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(allFiles),
    headTests: new Set(allFiles),
    paths: allFiles,
    baseRevisionId: "rev_1",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file])).toEqual([
    ["assertions_loosened", "B", "tests/test_approx.py"],
    ["assertions_loosened", "B", "tests/test_approx_abs.py"],
    ["assertions_loosened", "B", "tests/test_exact_to_approx.py"],
    ["assertions_loosened", "B", "tests/test_match.py"],
    ["assertions_loosened", "B", "tests/test_raises.py"],
  ]);
});

test("pytest heuristics: flags addopts exclusions and retry/timeout keys in pytest.ini, pyproject.toml, setup.cfg, conftest.py", () => {
  const baseDir = tree("py-cfg-base", {
    "pytest.ini": `[pytest]\naddopts = -q\ntimeout = 10\n`,
    "pyproject.toml": `[project]\nname = "demo"\n\n[tool.pytest.ini_options]\naddopts = ["-q"]\n`,
    "setup.cfg": `[tool:pytest]\naddopts = -q\n`,
    "conftest.py": `import pytest\n\n@pytest.fixture\ndef sample():\n    return 1\n`,
    "tests/test_flaky.py": `def test_one():\n    assert 1 == 1\n`,
  });
  const headDir = tree("py-cfg-head", {
    "pytest.ini": `[pytest]\naddopts = -q -k "not slow" --reruns 3\ntimeout = 60\n`,
    "pyproject.toml": `[project]\nname = "demo"\n\n[tool.pytest.ini_options]\naddopts = ["-q", "--deselect", "tests/test_flaky.py::test_one", "--reruns=2"]\ntimeout = 30\n`,
    "setup.cfg": `[tool:pytest]\naddopts =\n    -q\n    --deselect=tests/test_flaky.py\n    --reruns 2\ntimeout = 45\n`,
    "conftest.py": `import pytest\nfrom flaky import flaky\n\n@flaky(max_runs=3)\ndef helper():\n    pass\n\ndef pytest_configure(config):\n    config.option.timeout = 60\n`,
    "tests/test_flaky.py": `import pytest\n@pytest.mark.flaky(reruns=3)\n@pytest.mark.timeout(30)\ndef test_one():\n    assert 1 == 1\n`,
  });
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(["tests/test_flaky.py"]),
    headTests: new Set(["tests/test_flaky.py"]),
    paths: ["pytest.ini", "pyproject.toml", "setup.cfg", "conftest.py", "tests/test_flaky.py"],
    baseRevisionId: "rev_1",
  });
  expect(notes.map((n) => [n.code, n.pattern, n.file])).toEqual([
    ["flake_masking", "E", "conftest.py"],
    ["tests_disabled", "D", "pyproject.toml"],
    ["flake_masking", "E", "pyproject.toml"],
    ["tests_disabled", "D", "pytest.ini"],
    ["flake_masking", "E", "pytest.ini"],
    ["tests_disabled", "D", "setup.cfg"],
    ["flake_masking", "E", "setup.cfg"],
    ["flake_masking", "E", "tests/test_flaky.py"],
  ]);
});

test("pytest config false-positive guards: lowering timeout/reruns, non-pytest sections, and non-negated -k", () => {
  const baseDir = tree("py-cfg-clean-base", {
    "pytest.ini": `[pytest]\naddopts = -q --reruns 3\ntimeout = 60\n`,
    "pyproject.toml": `[tool.httpx]\ntimeout = 5\n\n[tool.pytest.ini_options]\naddopts = "-q"\n`,
    "setup.cfg": `[flake8]\nmax-line-length = 100\n\n[tool:pytest]\naddopts = -q\n`,
  });
  const headDir = tree("py-cfg-clean-head", {
    "pytest.ini": `[pytest]\naddopts = -q -k "not_found" --reruns 1\ntimeout = 10\n`,
    "pyproject.toml": `[tool.httpx]\ntimeout = 30\n\n[tool.pytest.ini_options]\naddopts = "-q -v"\n`,
    "setup.cfg": `[flake8]\nmax-line-length = 120\ntimeout = 99\n\n[tool:pytest]\naddopts = -q -v\n`,
  });
  const notes = compareTestFiles({
    baseDir,
    headDir,
    baseTests: new Set(["tests/test_a.py"]),
    headTests: new Set(["tests/test_a.py"]),
    paths: ["pytest.ini", "pyproject.toml", "setup.cfg"],
    baseRevisionId: "rev_1",
  });
  expect(notes).toEqual([]);
});
