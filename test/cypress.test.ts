import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { cypressCommand, parseCypressCounts } from "../src/services/cypress.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";

const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-cypress-"));
afterAll(() => Fs.rmSync(scratch, { recursive: true, force: true }));

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(scratch, "p-"));
  for (const [rel, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), content);
  }
  return dir;
};

const suites = async (files: Record<string, string>) => {
  const res = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* RunnerDetector).detect(project(files));
    }).pipe(Effect.provide(RunnerDetectorLive)),
  );
  return Object.fromEntries(res.suites.map((s) => [s.kind, s.testFiles]));
};

const BOTH = `export default defineConfig({ e2e: { baseUrl: "http://localhost:3000" }, component: { devServer: { framework: "react", bundler: "vite" } } });`;

test("default patterns: e2e and component specs in one suite, unit tests left to the unit runner", async () => {
  const found = await suites({
    "package.json": JSON.stringify({ devDependencies: { vitest: "^3", cypress: "^16" } }),
    "cypress.config.ts": BOTH,
    "cypress/e2e/login.cy.ts": "",
    "cypress/support/e2e.ts": "",
    "src/Button.cy.tsx": "",
    "src/math.test.ts": "",
  });
  expect(found).toEqual({ cypress: ["cypress/e2e/login.cy.ts", "src/Button.cy.tsx"], vitest: ["src/math.test.ts"] });
});

test("specs named like another runner's tests belong to Cypress only", async () => {
  const found = await suites({
    "package.json": JSON.stringify({ devDependencies: { vitest: "^3" } }),
    "cypress.config.js": `module.exports = { e2e: {
      // specPattern: "old/**/*.js",
      setupNodeEvents(on) { on("task", {}); },
      specPattern: ["./cypress/e2e/**/*.spec.ts", 'cypress/smoke/*.ts'], excludeSpecPattern: "*.wip.spec.ts" } };`,
    "cypress/e2e/a.spec.ts": "",
    "cypress/e2e/b.wip.spec.ts": "",
    "cypress/smoke/c.ts": "",
    "src/Card.cy.tsx": "",
    "src/math.spec.ts": "",
  });
  expect(found.cypress).toEqual(["cypress/e2e/a.spec.ts", "cypress/smoke/c.ts"]);
  expect(found.vitest).toEqual(["src/math.spec.ts"]);
});

test("a specPattern built by code falls back to the default and says so", async () => {
  const dir = project({
    "cypress.config.ts": `export default { e2e: { specPattern: process.env.SPECS } }`,
    "cypress/e2e/a.cy.ts": "",
  });
  const res = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* RunnerDetector).detect(dir);
    }).pipe(Effect.provide(RunnerDetectorLive)),
  );
  expect(res.kind).toBe("cypress");
  expect(res.testFiles).toEqual(["cypress/e2e/a.cy.ts"]);
  expect(res.reason).toContain("could not be read");
});

/** A stand-in for Cypress: logs its arguments, then prints and exits as told. */
const runShard = (files: Array<string>, fake: { out: string; code: number }, filter?: string) => {
  const dir = project({ "cypress.config.ts": BOTH, "out.txt": fake.out });
  const bin = Path.join(dir, "cypress");
  Fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >>args.txt\ncat out.txt\nexit ${fake.code}\n`, { mode: 0o755 });
  // A display that is set keeps the script from starting Xvfb.
  const env = { ...process.env, DISPLAY: ":0" };
  const p = Bun.spawnSync([...cypressCommand({ rootDir: dir, bin, files, filter })], { cwd: dir, env });
  const log = Path.join(dir, "args.txt");
  const calls = Fs.existsSync(log) ? Fs.readFileSync(log, "utf-8").trim().split("\n") : [];
  return { exitCode: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString(), calls };
};
/** The results box of one spec, as Cypress 16.6.0 prints it in color. */
const box = (...n: [number, number, number, number]) =>
  ["Passing", "Failing", "Pending", "Skipped"]
    .map((l, i) => `  \u001b[90m│\u001b[39m \u001b[90m${`${l}:`.padEnd(13)}\u001b[39m \u001b[32m${String(n[i]).padEnd(80)}\u001b[39m \u001b[90m│\u001b[39m\n`)
    .join("");

test("one shard runs its e2e specs, then its component specs", () => {
  const r = runShard(["cypress/e2e/a.cy.ts", "src/B.cy.tsx"], { out: box(1, 0, 0, 0), code: 0 });
  expect(r.exitCode).toBe(0);
  expect(r.calls.map((c) => c.replace(/ --config \S+/, ""))).toEqual([
    "run --e2e --spec cypress/e2e/a.cy.ts --port 0",
    "run --component --spec src/B.cy.tsx --port 0",
  ]);
  expect(r.calls[0]).toMatch(/screenshotsFolder=\S+,videosFolder=\S+,downloadsFolder=\S+/);
});

test("a pass that left a spec out, or whose failure count wrapped to 0, is not a pass", () => {
  const files = ["cypress/e2e/a.cy.ts", "cypress/e2e/b.cy.ts"];
  const ok = box(1, 0, 0, 0);
  expect(runShard(files, { out: ok + ok, code: 0 }).exitCode).toBe(0);
  const short = runShard(files, { out: ok, code: 0 });
  expect(short.exitCode).toBe(1);
  expect(short.stderr).toContain("ran 1 of the 2 spec files");
  expect(runShard(files, { out: ok + box(0, 256, 0, 0), code: 0 }).exitCode).toBe(1);
  expect(runShard(files, { out: ok + box(0, 3, 0, 0), code: 3 }).exitCode).toBe(3);
});

test("a name filter and a missing binary fail with a reason", () => {
  const filtered = runShard(["cypress/e2e/a.cy.ts"], { out: box(1, 0, 0, 0), code: 0 }, "logs in");
  expect([filtered.exitCode, filtered.calls]).toEqual([2, []]);
  expect(filtered.stderr).toContain("cannot pick tests by name");
  const missing = Bun.spawnSync([
    ...cypressCommand({ rootDir: scratch, bin: "no-such-cypress", files: ["a.cy.ts"], filter: undefined }),
  ]);
  expect(missing.exitCode).toBe(127);
});

test("counts are summed over every spec of both types, however long the output", () => {
  const long = "x".repeat(100).concat("\n").repeat(3000);
  const r = runShard(["cypress/e2e/a.cy.ts", "cypress/e2e/b.cy.ts"], { out: long + box(1, 0, 2, 0) + long + box(3, 2, 0, 4), code: 2 });
  expect(r.stdout.length).toBeGreaterThan(2 * long.length);
  expect(parseCypressCounts(r.stderr, r.exitCode)).toEqual({ passed: 4, failed: 2, skipped: 6 });
  const both = runShard(["cypress/e2e/a.cy.ts", "src/B.cy.tsx"], { out: box(1, 0, 0, 0), code: 0 });
  expect(parseCypressCounts(both.stderr, both.exitCode)).toEqual({ passed: 2, failed: 0, skipped: 0 });
  const empty = runShard(["cypress/e2e/a.cy.ts"], { out: box(0, 0, 0, 0), code: 0 });
  expect(parseCypressCounts(empty.stderr, empty.exitCode)).toEqual({ passed: 0, failed: 0, skipped: 0 });
  expect(parseCypressCounts("", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
});
