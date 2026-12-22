import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { RunnerKind } from "../src/schema.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";
import { extractJunit, parseJunit } from "../src/services/test-report.ts";

const dirs: Array<string> = [];
afterAll(() => dirs.forEach((d) => Fs.rmSync(d, { recursive: true, force: true })));

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-rstest-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), text);
  }
  return dir;
};
const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const detect = (files: Record<string, string>, override?: RunnerKind) =>
  Effect.runSync(detector.detect(project(files), override));
const pkg = (devDependencies: Record<string, string>, testScript?: string) =>
  JSON.stringify({ devDependencies, ...(testScript ? { scripts: { test: testScript } } : {}) });
const installed = (version: string) => ({ "node_modules/@rstest/core/package.json": JSON.stringify({ version }) });

test("detects rstest from its script, config or package, and nothing else over the same files", () => {
  const tests = { "src/a.test.ts": "" };
  const cases: Array<Record<string, string>> = [
    { "package.json": pkg({}, "rstest run") },
    { "rstest.config.mts": "" },
    { "package.json": pkg({ "@rstest/core": "^0.12.6" }) },
    // Common beside rstest; neither makes it another runner's project.
    { "package.json": pkg({ "@rstest/core": "^0.12.6", "@testing-library/jest-dom": "6" }), "bun.lock": "" },
  ];
  for (const files of cases) {
    const d = detect({ ...files, ...tests });
    expect([d.kind, d.supportsSharding, d.testFiles]).toEqual(["rstest", true, ["src/a.test.ts"]]);
    expect(d.suites.map((s) => s.kind)).not.toContain("jest");
    expect(d.suites.map((s) => s.kind)).not.toContain("vitest");
  }
});

test("other runners keep their projects", () => {
  const tests = { "src/a.test.ts": "" };
  expect(detect({ "package.json": pkg({ jest: "30" }, "jest"), ...tests }).suites.map((s) => s.kind)).toEqual(["jest"]);
  expect(detect({ "package.json": pkg({ vitest: "4" }), ...tests }).suites.map((s) => s.kind)).toEqual(["vitest"]);
  // The Rust crate of the same name.
  const rust = detect({ "Cargo.toml": '[dev-dependencies]\nrstest = "0.26"\n', "src/lib.rs": "" });
  expect(rust.kind).toStartWith("cargo-");
  expect(rust.suites.map((s) => s.kind)).not.toContain("rstest");
});

test("stays the primary suite beside an E2E runner", () => {
  for (const [config, spec, kind] of [
    ["playwright.config.ts", "e2e/login.spec.ts", "playwright"],
    ["cypress.config.ts", "cypress/e2e/login.cy.ts", "cypress"],
  ] as const) {
    const d = detect({ "rstest.config.ts": "", "src/a.test.ts": "", [config]: "export default {}", [spec]: "" });
    expect(d.suites.map((s) => [s.kind, s.testFiles])).toEqual([["rstest", ["src/a.test.ts"]], [kind, [spec]]]);
  }
});

test("lists rstest's default test files, leaving helpers in __tests__ and E2E specs out", () => {
  const d = detect({
    "rstest.config.ts": "",
    "src/a.test.ts": "",
    "src/b.spec.mjs": "",
    "src/__tests__/c.test.tsx": "",
    "src/__tests__/helper.ts": "",
    "e2e/login.spec.ts": "",
  });
  expect(d.testFiles).toEqual(["src/__tests__/c.test.tsx", "src/a.test.ts", "src/b.spec.mjs"]);
});

test("files are matched exactly from rstest 0.12; older versions do not shard", () => {
  const command = (rootDir: string, filter?: string) =>
    detector.buildShardCommand({ rootDir, runner: "rstest", files: ["src/a.test.ts"], shardIndex: 0, shardCount: 2, ...(filter ? { filter } : {}) }).cmd;
  const flags = ["--pool.maxWorkers=1", "--reporter=default", "--reporter=junit"];
  expect(command(project({}), "adds")).toEqual(["rstest", "run", '"src/a.test.ts"', ...flags, "-t", "adds"]);
  for (const v of ["0.12.0", "1.0.0-rc.1"]) expect(command(project(installed(v)))).toContain('"src/a.test.ts"');
  expect(command(project(installed("0.11.12")))).toContain("src/a.test.ts");
  expect(detect({ "rstest.config.ts": "", ...installed("0.11.12") }).supportsSharding).toBe(false);
  expect(detect({ "rstest.config.ts": "", ...installed("0.12.6") }).supportsSharding).toBe(true);
});

// Real output of rstest 0.12.6.
const FAILED = `
log | src/b.test.ts > ups
Tests 9 passed

 ✗ src/b.test.ts (3)
  ✓ ups (1ms)
  ✗ g > h > bad & <b> (4ms)
    expected 'A' to be 'B' // Object.is equality

 Test Files 1 failed
      Tests 1 failed | 1 passed | 1 skipped | 1 todo (4)
   Duration 107ms (build 29ms, tests 78ms)

<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="rstest tests" tests="2" failures="1" errors="0" skipped="0" time="0.078" timestamp="2026-12-22T17:35:48.669Z">
  <testsuite name="src/b.test.ts" tests="2" failures="1" errors="0" skipped="0" time="0.005" timestamp="2026-12-22T17:35:48.668Z">
    <testcase name="ups" classname="src/b.test.ts" time="0.001">
    </testcase>
    <testcase name="g &gt; h &gt; bad &amp; &lt;b&gt;" classname="src/b.test.ts" time="0.004">
      <failure message="expected &apos;A&apos; to be &apos;B&apos; // Object.is equality" type="AssertionError">expected &apos;A&apos; to be &apos;B&apos; // Object.is equality
at src/b.test.ts:5:21</failure>
    </testcase>
  </testsuite>
</testsuites>
`;

test("reads counts and per-test results", () => {
  const { xml, rest } = extractJunit(FAILED);
  expect(detector.parseOutput("rstest", rest, "", 1)).toEqual({ passed: 1, failed: 1, skipped: 2 });
  const tests = parseJunit(xml!)!;
  expect(tests.map((t) => [t.id, t.status])).toEqual([
    ["src/b.test.ts::ups", "passed"],
    ["src/b.test.ts::g > h > bad & <b>", "failed"],
  ]);
  expect(tests[1]).toMatchObject({ kind: "AssertionError", line: 5 });

  const counts = (stdout: string, code: number) => detector.parseOutput("rstest", stdout, "", code);
  // A file that did not load, beside one that passed.
  expect(counts(" Test Files 1 failed | 1 passed (2)\n      Tests 2 passed | 1 skipped (3)\n", 1)).toEqual({ passed: 2, failed: 1, skipped: 1 });
  expect(counts("\x1b[90m      Tests\x1b[39m \x1b[1m\x1b[32m3 passed\x1b[39m\x1b[22m\n", 0)).toEqual({ passed: 3, failed: 0, skipped: 0 });
  expect(counts(" Test Files no tests\n      Tests no tests\n", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  // `passWithNoTests` in the config: nothing ran, so nothing passed.
  expect(counts(" Test Files no tests\n      Tests no tests\n", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
});

test("affected follows imports, rstest's own mock helpers, and whole-folder imports", () => {
  const rootDir = project({
    "package.json": pkg({ "@rstest/core": "0.12.6" }),
    "rstest.config.ts": "",
    "src/a.ts": "export const a = 1",
    "src/b.ts": "export const b = 1",
    "src/a.test.ts": 'import { test } from "@rstest/core"; import { a } from "./a"',
    "src/b.test.ts": 'import { test } from "@rstest/core"; import { b } from "./b"',
    "src/mock.test.ts": 'import { rs } from "@rstest/core"; rs.requireMock("./a")',
    "src/folder.test.ts": 'import { test } from "@rstest/core"; require.context("./", false, /\\.ts$/)',
  });
  const allTests = ["src/a.test.ts", "src/b.test.ts", "src/folder.test.ts", "src/mock.test.ts"];
  const graph = Effect.runSync(DependencyGraph.pipe(Effect.provide(DependencyGraphLive)));
  const affected = (changed: string) =>
    Effect.runSync(graph.selectAffectedTests({ rootDir, runner: "rstest", allTests, changedFiles: [changed] })).selected;
  expect(affected("src/a.ts")).toEqual(["src/a.test.ts", "src/folder.test.ts", "src/mock.test.ts"]);
  expect(affected("src/b.ts")).toEqual(["src/b.test.ts", "src/folder.test.ts"]);
  expect(affected("rstest.config.ts")).toEqual(allTests);
});
