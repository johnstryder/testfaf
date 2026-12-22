import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";

const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-deno-"));
afterAll(() => Fs.rmSync(root, { recursive: true, force: true }));

const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const graph = Effect.runSync(DependencyGraph.pipe(Effect.provide(DependencyGraphLive)));

const DENO = 'Deno.test("t", () => {});\n';
let n = 0;
/** A list of paths holds a Deno test in each; an object gives the contents. */
const project = (files: Record<string, string>, denoTests: ReadonlyArray<string> = []): string => {
  const dir = Path.join(root, String(n++));
  for (const [path, text] of [...Object.entries(files), ...denoTests.map((p) => [p, DENO] as const)]) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), text);
  }
  return dir;
};
const detect = (dir: string) => Effect.runSync(detector.detect(dir));
const command = (dir: string, files: ReadonlyArray<string>, filter?: string) =>
  detector.buildShardCommand({
    rootDir: dir,
    runner: "deno",
    files,
    shardIndex: 0,
    shardCount: 1,
    ...(filter !== undefined ? { filter } : {}),
  }).cmd;

test.each(["deno.json", "deno.jsonc", "deno.lock"])("%s makes a project a Deno project", (marker) => {
  const d = detect(
    project({ [marker]: "{}", "a.spec.ts": DENO, "contest.ts": DENO }, [
      "a_test.ts",
      "a.test.tsx",
      "sub/test.js",
      "sub/__tests__/deep/x.ts",
      "routes/[id]_test.mts",
    ]),
  );
  expect(d.kind).toBe("deno");
  expect(d.supportsSharding).toBe(true);
  expect(d.testFiles).toEqual(["a.test.tsx", "a_test.ts", "routes/[id]_test.mts", "sub/__tests__/deep/x.ts", "sub/test.js"]);
});

test("a deno.json does not take a Bun, Vitest, Node or Mocha project", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["bun", { "bun.lock": "", "a.test.ts": 'import { test } from "bun:test";' }],
    ["bun", { "a.test.ts": 'import { test } from "bun:test";' }],
    ["vitest", { "package.json": '{"devDependencies":{"vitest":"4"}}', "a.test.ts": 'import { test } from "vitest";' }],
    ["node-test", { "package.json": '{"scripts":{"test":"node --test"}}', "a.test.ts": 'import test from "node:test";' }],
    ["bun", { "package.json": '{"scripts":{"test":"mocha"}}', "a.test.js": 'it("x", () => {});' }],
  ];
  for (const [kind, files] of cases) {
    const d = detect(project({ "deno.json": '{"tasks":{"test":"deno test -A"}}', "deno.lock": "{}", ...files }));
    expect(d.kind).toBe(kind as typeof d.kind);
    expect(d.suites.map((s) => s.kind)).not.toContain("deno");
  }
});

test("next to another runner, each gets the files written for it", () => {
  const d = detect(
    project(
      { "deno.json": "{}", "bun.lock": "", "a.test.ts": 'import { test } from "bun:test";' },
      ["b.test.ts", "c_test.ts"],
    ),
  );
  expect(d.suites.map((s) => [s.kind, s.testFiles])).toEqual([
    ["bun", ["a.test.ts"]],
    ["deno", ["b.test.ts", "c_test.ts"]],
  ]);
  // A lock file left over from another tool does not matter when every test is Deno's.
  expect(detect(project({ "deno.json": "{}", "bun.lock": "" }, ["b.test.ts"])).kind).toBe("deno");
});

test("test.include, exclude and workspace members decide which files are tests", () => {
  const files = ["a/a_test.ts", "a/skip_test.ts", "b/x/keep_test.ts", "b/x_test.ts", "tests/odd.ts", "tests/t_test.ts"];
  const found = (config: string, more: Record<string, string> = {}) =>
    detect(project({ "deno.jsonc": config, ...more }, files)).testFiles;
  expect(found('{ // comment\n "test": { "include": ["tests/"], }, }')).toEqual(["tests/t_test.ts"]);
  expect(found('{"test":{"include":["tests/*.ts"]}}')).toEqual(["tests/odd.ts", "tests/t_test.ts"]);
  expect(found('{"exclude":["b","tests"],"test":{"exclude":["!b/x"]}}')).toEqual(["a/a_test.ts", "a/skip_test.ts", "b/x/keep_test.ts"]);
  // Deno's globs have no {a,b}, so this excludes nothing.
  expect(found('{"exclude":["{a,b}/*.ts","tests"]}')).toHaveLength(4);
  const member = { "a/deno.json": '{"test":{"exclude":["skip_test.ts"]}}' };
  expect(found('{"workspace":["./a"]}', member)).not.toContain("a/skip_test.ts");
  expect(found('{"workspace":{"members":["*"]}}', member)).not.toContain("a/skip_test.ts");
  expect(found("{}", member)).toContain("a/skip_test.ts");
  expect(found('{"tasks":{"test":"deno test -A a/"}}')).toEqual(["a/a_test.ts", "a/skip_test.ts"]);
});

test("a shard gets the flags and permissions of the project's own test task", () => {
  const plain = project({ "deno.json": "{}" }, ["a_test.ts"]);
  expect(command(plain, ["a_test.ts", "routes/[id]_test.ts"], "-x y")).toEqual([
    "deno", "test", "--permit-no-files", "--filter=-x y", "./a_test.ts", "./routes/[id]_test.ts",
  ]);

  const flagsOf = (config: object, pkg = "{}") =>
    command(project({ "deno.json": JSON.stringify(config), "package.json": pkg }), []).slice(2, -1);
  expect(
    flagsOf({
      tasks: {
        test: "deno task build && X=1 deno test -RW --allow-net='a.com,b.com' --allow-env=$X --unstable-kv --watch --parallel --coverage=cov --reporter dot --filter foo --config ci.json src/ | tee log",
      },
    }),
  ).toEqual(["-RW", "--allow-net=a.com,b.com", "--unstable-kv", "--config", "ci.json"]);
  expect(flagsOf({ tasks: { test: { command: "deno test -A" } } })).toEqual(["-A"]);
  expect(flagsOf({}, '{"scripts":{"test":"deno test --allow-read"}}')).toEqual(["--allow-read"]);
  // Deno refuses to run without -P when the config sets permissions for tests.
  expect(flagsOf({ test: { permissions: { env: true } } })).toEqual(["-P"]);
  expect(flagsOf({ tasks: { test: "deno test -A" }, test: { permissions: { env: true } } })).toEqual(["-A"]);
});

test("parseOutput reads deno's last summary line and does not count steps", () => {
  const parse = (out: string, code: number) => detector.parseOutput("deno", out, "", code);
  expect(parse("ok | 99 passed | 5 failed (1ms)\nFAILED | 3 passed (2 steps) | 1 failed (1 step) | 1 ignored (77ms)\n\nerror: Test failed", 1)).toEqual(
    { passed: 3, failed: 1, skipped: 1 },
  );
  expect(parse("\x1b[0m\x1b[32mok\x1b[0m | 2 passed | 0 failed \x1b[38;5;245m(3ms)\x1b[0m", 0)).toEqual({ passed: 2, failed: 0, skipped: 0 });
  expect(parse("ok | 0 passed | 0 failed | 3 filtered out (3ms)", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
  expect(parse("error: Type checking failed.", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
});

test("affected runs every Deno test: a changed type can fail a test that only imports the type", () => {
  const dir = project({ "deno.json": "{}", "types.ts": "export interface P { x: number }", "a_test.ts": `import type { P } from "./types.ts";\n${DENO}` }, ["b_test.ts"]);
  const sel = Effect.runSync(
    graph.selectAffectedTests({ rootDir: dir, runner: "deno", allTests: ["a_test.ts", "b_test.ts"], changedFiles: ["types.ts"] }),
  );
  expect(sel.selected).toEqual(["a_test.ts", "b_test.ts"]);
  expect(sel.reason).toContain("not traced for deno");
});
