import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { RunnerKind } from "../src/schema.ts";
import { makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { collectShardClosure, DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";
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

const config = (options: string) => ({ "rstest.config.ts": `import { defineConfig } from "@rstest/core";\nexport default defineConfig({ ${options} });` });
const IN_SOURCE = "if (import.meta.rstest) {}";

test("finds the files a custom include names, and in-source tests", () => {
  const files = (options: string, more: Record<string, string> = {}) =>
    detect({
      ...config(options),
      "src/a.test.ts": "",
      "src/legacy/old.test.ts": "",
      "checks/price.check.ts": "",
      "src/tax.ts": IN_SOURCE,
      "src/plain.ts": "",
      ...more,
    }).testFiles;
  const byDefault = ["src/a.test.ts", "src/legacy/old.test.ts"];
  // `include` replaces the default patterns.
  expect(files('include: ["checks/**/*.check.ts"]')).toEqual(["checks/price.check.ts"]);
  expect(files("include: ['<rootDir>/checks/*.ts', './src/*.test.ts',], // [\n")).toEqual(["checks/price.check.ts", "src/a.test.ts"]);
  expect(files('include: ["**/*.@(test|check).?(c|m)[jt]s?(x)"]')).toEqual(["checks/price.check.ts", ...byDefault]);
  expect(files('"includeSource": ["src/**/*.ts"]')).toEqual([...byDefault, "src/tax.ts"]);
  // As rstest does, a folder leaves out all that is in it.
  for (const p of ["src/legacy", "src/legacy/", "**/legacy/**"]) expect(files(`exclude: ["${p}"]`)).toEqual(["src/a.test.ts"]);
  // Not the options of the same name inside others, nor in a comment, a string or a regular expression.
  expect(files('coverage: { include: ["src/**"] }, /* include: ["x"], */ name: "a, include: [", test: /[{"\'/]/, plugins: [x({ root: 1 })]')).toEqual(byDefault);
  // Files that look like Playwright's belong to it only where the project has it.
  const e2e = { "e2e/login.test.ts": "" };
  expect(files('include: ["e2e/*.test.ts"]', e2e)).toEqual(["e2e/login.test.ts"]);
  expect(files('include: ["{e2e,src}/*.test.ts"]', { ...e2e, "playwright.config.ts": "" })).toEqual(["src/a.test.ts"]);
});

test("a config that does not show its test files leaves them to rstest, in one shard", () => {
  const base = { "src/a.test.ts": "", "checks/price.check.ts": "" };
  const raw = (text: string) => ({ "rstest.config.ts": text });
  const unclear: Array<Record<string, string>> = [
    config("include: patterns"),
    config("include"),
    config("include: [`${dir}/*.ts`]"),
    config('include: ["src/*.test.ts", ...more]'),
    config('include: ["**/*.ts", "!src/**"]'),
    config('include: ["../shared/*.ts"]'),
    config('include: ["src/[id]/*.ts"]'), // also a folder named `[id]`
    config("...shared"),
    config("extends: withRslibConfig()"),
    config('root: "src"'),
    config("exclude: { patterns: [], override: true }"),
    config("projects: [{ include: ['checks/*'] }]"),
    config('projects: ["./unit.config.ts"]'),
    { ...config('projects: ["packages/*"]'), "packages/x/rstest.config.ts": config('include: ["*.check.ts"]')["rstest.config.ts"] },
    // testfaf does not look into `examples/`.
    { ...config('include: ["examples/**/*.ts"]'), "examples/a.ts": "" },
    raw("export default shared;"),
    raw("export default defineConfig(({ env }) => ({ include: [env] }));"),
  ];
  for (const files of unclear) {
    const d = detect({ ...base, ...files });
    expect([Object.values(files)[0], d.testFiles, d.supportsSharding]).toEqual([Object.values(files)[0]!, [".", "src/a.test.ts"], false]);
    expect(d.reason).toContain("rstest picks them");
    const { cmd } = detector.buildShardCommand({ rootDir: "/x", runner: "rstest", files: d.testFiles, shardIndex: 0, shardCount: 1 });
    expect(cmd.slice(1, 3)).toEqual(["run", "--pool.maxWorkers=1"]);
  }
  // Projects without patterns of their own still shard.
  const projects = detect({ ...base, ...config('projects: ["packages/*"]'), "packages/x/rstest.config.ts": config("globals: true")["rstest.config.ts"] });
  expect([projects.testFiles, projects.supportsSharding]).toEqual([["src/a.test.ts"], true]);
});

test("follows the test script's flags that choose files", () => {
  const more = { "src/a.test.ts": "", "checks/p.check.ts": "", "config/all.ts": 'export default { include: ["checks/*.ts"] }' };
  const run = (scripts: Record<string, string>) => {
    const rootDir = project({ ...more, "package.json": JSON.stringify({ scripts, devDependencies: { "@rstest/core": "0.12.6" } }) });
    const d = Effect.runSync(detector.detect(rootDir)).suites.find((s) => s.kind === "rstest")!;
    const { cmd } = detector.buildShardCommand({ rootDir, runner: "rstest", files: d.testFiles, shardIndex: 0, shardCount: 1 });
    return { files: d.testFiles, flags: cmd.slice(2, cmd.indexOf("--pool.maxWorkers=1")), reason: d.reason, shards: d.supportsSharding };
  };
  // The config `-c` names is read like the usual one, so its tests still shard.
  for (const c of ["-c config/all.ts", "--config=./config/all.ts", "--globals -c 'config/all.ts' --coverage"]) {
    expect(run({ test: `tsc && CI=1 npx rstest run ${c}` })).toMatchObject({ files: ["checks/p.check.ts"], shards: true });
  }
  expect(run({ test: "rstest run -c config/all.ts" }).flags).toEqual(["-c", "config/all.ts", '"checks/p.check.ts"']);
  // With other flags rstest picks the files itself.
  const whole = { files: [".", "src/a.test.ts"], shards: false };
  expect(run({ test: "rstest run --include 'checks/*.ts' --include=\"src/*.ts\" --exclude x --bail 1" })).toMatchObject({
    ...whole,
    flags: ["--include", "checks/*.ts", "--include", "src/*.ts", "--exclude", "x"],
  });
  for (const f of ["-r src", "--project unit", "-c elsewhere.ts"]) expect(run({ test: `rstest ${f}` })).toMatchObject({ ...whole, flags: f.split(" ") });
  // Through other scripts, which may name each other.
  const nested = { test: "npm run lint && pnpm unit", lint: "eslint -c x.js", unit: "yarn run rs --include 'checks/*'", rs: "rstest run" };
  expect(run(nested)).toMatchObject({ ...whole, flags: ["--include", "checks/*"] });
  expect(run({ test: "npm run a", a: "npm run test" })).toMatchObject({ files: ["src/a.test.ts"] });
  const all = (test: string, more: Record<string, string> = {}) =>
    run({ test, "test:unit": "rstest run -c config/all.ts", "test:e2e:ci": "rstest run -c never.ts", lint: "eslint -c x.js", ...more });
  for (const test of [
    "run-s lint test:unit",
    "run-p 'test:*'",
    "run-s 'test:@(unit|other)'",
    "npx npm-run-all --silent --max-parallel 2 -s lint -p test:u*",
    "node_modules/.bin/run-s -l \"test:unit -- --bail 1\"",
    "npm run --silent test:unit",
    // npm takes a flag before `--` for its own.
    "npm run test:unit --include x",
    "run-s 'test:unit --include x'",
  ]) {
    expect([test, all(test)]).toEqual([test, expect.objectContaining({ files: ["checks/p.check.ts"], flags: ["-c", "config/all.ts"].concat('"checks/p.check.ts"') })]);
  }
  for (const [test, value] of [["run-s 'plain -- --include {1}' -- a/*.ts", "a/*.ts"], ["run-s 'plain -- {@}' -- --include b", "b"], ["run-s 'plain -- --include {1:-c}'", "c"], ["npm run plain -- --include d", "d"]] as const) {
    expect([test, all(test, { plain: "rstest run" }).flags]).toEqual([test, ["--include", value]]);
  }
  expect(all("run-s test:**").reason).toContain("testfaf runs only the first");
  // What cannot be followed is said, not hidden.
  expect(run({ test: "rstest run -c $CONFIG" }).reason).toContain("Runs will not be green: the `test` script gives rstest a flag with a shell variable");
  expect(run({ test: "rstest run && rstest run -c config/all.ts" }).reason).toContain("testfaf runs only the first");
  expect(run({ test: "rstest run src && rstest run other" }).reason).not.toContain("only the first");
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
  // Tests only rstest knows of may import anything, so they always run, and all files are sent along.
  const whole = Effect.runSync(
    graph.selectAffectedTests({ rootDir, runner: "rstest", allTests: [".", ...allTests], changedFiles: ["src/a.ts"] }),
  );
  expect(whole.selected).toContain(".");
  expect(collectShardClosure(rootDir, [".", "src/a.test.ts"])).toContain("src/b.ts");
});

const serve = (dataDir: string) => {
  const web = makeWebHandler({ dataDir, maxConcurrency: 2 });
  const post = async (path: string, body: unknown) =>
    (await (
      await web.handler(
        new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      )
    ).json()) as any;
  return { post, stop: () => web.dispose() };
};

test("a revision stored before every test was found runs them all, and is no longer green", async () => {
  const dataDir = project({});
  // Stands in for rstest: the check fails, and runs when it is named or no file is.
  const fake = `#!/bin/sh
case "$*" in *price.check*) ;; *.test.ts*) echo "      Tests 1 passed (1)"; exit 0;; esac
echo "      Tests 1 failed | 1 passed (2)"; exit 1
`;
  const sourceDir = project({
    ...config('include: ["src/*.test.ts", "checks/*.check.ts"]'),
    "src/a.test.ts": "",
    "checks/price.check.ts": "",
    "node_modules/.bin/rstest": fake,
  });
  Fs.chmodSync(Path.join(sourceDir, "node_modules/.bin/rstest"), 0o755);
  const first = serve(dataDir);
  const { workspaceId, revisionId, detected } = await first.post("/v0/upload_test", { sourceDir });
  expect(detected.testFiles).toEqual(["checks/price.check.ts", "src/a.test.ts"]);
  await first.stop();

  // The data as the old version left it: without the check, and green.
  const db = new Database(Path.join(dataDir, "testfaf.db"));
  const old = { testFiles: ["src/a.test.ts"], supportsSharding: true };
  db.query("UPDATE revisions SET detected_json = ?2 WHERE id = ?1").run(
    revisionId,
    JSON.stringify({ ...detected, ...old, suites: detected.suites.map((s: object) => ({ ...s, ...old })) }),
  );
  const green = db.query("INSERT INTO green_runs (revision_id, workspace_id, runner) VALUES (?1, ?2, ?3)");
  for (const runner of ["rstest", "phpunit"]) green.run(revisionId, workspaceId, runner);
  db.exec("PRAGMA user_version = 2");
  db.close();

  const second = serve(dataDir);
  const run = await second.post("/v0/run_test", { workspaceId, mode: "affected" });
  expect([run.ok, run.passed, run.failed, run.shards.length]).toEqual([false, 1, 1, 1]);
  await second.stop();
  const after = new Database(Path.join(dataDir, "testfaf.db"));
  expect(after.query("SELECT runner FROM green_runs").all()).toEqual([{ runner: "phpunit" }]);
  after.close();
});

test("a run is not green when the test script runs tests that testfaf cannot", async () => {
  const server = serve(project({}));
  const upload = async (script: string) => {
    const sourceDir = project({
      "package.json": pkg({ "@rstest/core": "0.12.6" }, script),
      "src/a.test.ts": "",
      "node_modules/.bin/rstest": '#!/bin/sh\necho "      Tests 1 passed (1)"\n',
    });
    Fs.chmodSync(Path.join(sourceDir, "node_modules/.bin/rstest"), 0o755);
    return (await server.post("/v0/upload_test", { sourceDir })).workspaceId as string;
  };
  const run = (workspaceId: string, more: object) => server.post("/v0/run_test", { workspaceId, ...more });
  for (const [script, why] of [
    ["rstest run && rstest run -c other.config.ts", "more than once"],
    ["rstest run -c $CONFIG", "shell variable"],
  ] as const) {
    const id = await upload(script);
    // Again as `affected`: the first run must not have proven anything.
    for (const mode of ["all", "affected"]) {
      const res = await run(id, { mode });
      expect([script, mode, res.ok, res.passed, res.failed]).toEqual([script, mode, false, 1, 0]);
      expect(res.message).toContain(why);
    }
    expect((await run(id, { mode: "files", files: ["src/a.test.ts"] })).ok).toBe(true);
  }
  for (const script of ["rstest run", "rstest run -c '$literal.ts'", "rstest run --bail $N", "rstest run a && rstest run b"]) {
    expect([script, (await run(await upload(script), { mode: "all" })).ok]).toEqual([script, true]);
  }
  await server.stop();
});
