import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { RunnerKind } from "../src/schema.ts";
import { makeWebHandler } from "../src/server.ts";
import { ResultCache, SqliteResultCacheLive } from "../src/services/cache.ts";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive, type RunnerDetectorService } from "../src/services/detector.ts";
import { TestfafDb } from "../src/services/snapshot-store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-phpunit-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), text, { mode: 0o755 });
  }
  return dir;
};

const use = <A>(f: (d: RunnerDetectorService) => A): Promise<A> =>
  Effect.runPromise(RunnerDetector.pipe(Effect.map(f), Effect.provide(RunnerDetectorLive)));

const command = (rootDir: string, files: ReadonlyArray<string>, filter?: string) =>
  use((d) => [
    ...d.buildShardCommand({ rootDir, runner: "phpunit", files, shardIndex: 0, shardCount: 1, ...(filter ? { filter } : {}) }).cmd,
  ]);

const installed = (version: string) => JSON.stringify({ packages: [{ name: "phpunit/phpunit", version }] });

/**
 * Stands in for PHPUnit: like the real one, `version` decides which arguments it runs. A file fails
 * when it says so. Prints a `[start]` line with its arguments each time it is started.
 */
const fakePhpunit = (version: string) => `#!/bin/sh
echo "PHPUnit ${version} by Sebastian Bergmann and contributors."
[ "$1" = --version ] && exit 0
printf '[start]'; printf ' <%s>' "$@"; echo
[ "$1" = --filter ] && shift 2
case ${version} in
[1-9].*)
  # Runs one argument. A class with suite() reads the rest itself.
  if grep -q 'function suite()' "$1"; then shift; else set -- "$1"; fi;;
10.[0-3].*) set -- "$1";;
esac
bad=0; total=$#
for f; do ! grep -q FAIL "$f" || bad=$((bad + 1)); done
[ $bad = 0 ] && { echo "OK ($total tests, $total assertions)"; exit 0; }
printf 'FAILURES!\\nTests: %d, Assertions: %d, Failures: %d.\\n' $total $total $bad; exit 1
`;

const FILES = { "tests/ATest.php": "<?php", "tests/BTest.php": "<?php FAIL", "tests/my dir/CTest.php": "<?php" };
const NAMES = Object.keys(FILES);

describe("phpunit", () => {
  test("passes every file at once to a PHPUnit known to run them all", async () => {
    for (const version of ["10.4.0", "10.5.67", "v13.5.5"]) {
      const rootDir = project({ "vendor/bin/phpunit": "", "vendor/composer/installed.json": installed(version) });
      expect(await command(rootDir, NAMES, "adds two")).toEqual([
        Path.join(rootDir, "vendor/bin/phpunit"), ...NAMES, "--filter", "adds two",
      ]);
    }
  });

  test("runs every file once on each version, whatever is known of it", async () => {
    // Version, whether composer's record of it is there, and how often PHPUnit is started.
    const cases = [
      ["7.5.20", true, 1],
      ["9.6.39", true, 1],
      ["9.6.39", false, 1],
      ["10.0.0", true, 3],
      ["10.3.5", false, 3],
      ["10.4.0", false, 1],
      ["13.5.5", false, 1],
    ] as const;
    for (const [version, recorded, starts] of cases) {
      const rootDir = project({
        ...FILES,
        "vendor/bin/phpunit": fakePhpunit(version),
        ...(recorded ? { "vendor/composer/installed.json": installed(version) } : {}),
      });
      const run = async (files: Array<string>, filter?: string) => {
        const res = Bun.spawnSync(await command(rootDir, files, filter), { cwd: rootDir });
        const out = res.stdout.toString();
        const counts = await use((d) => d.parseOutput("phpunit", out, res.stderr.toString(), res.exitCode));
        return { counts, exitCode: res.exitCode, started: out.match(/^\[start\].*$/gm) ?? [] };
      };
      // The failure is neither first nor last, so no pass before or after may hide it.
      const all = await run(NAMES, "it's two");
      expect([version, all.counts, all.exitCode]).toEqual([version, { passed: 2, failed: 1, skipped: 0 }, 1]);
      expect(all.started).toHaveLength(starts);
      for (const line of all.started) expect(line).toContain("<--filter> <it's two>");
      for (const f of NAMES) expect(all.started.join("\n").split(`<${f}>`)).toHaveLength(2);

      const passing = await run(["tests/ATest.php", "tests/my dir/CTest.php"]);
      expect([passing.counts, passing.exitCode]).toEqual([{ passed: 2, failed: 0, skipped: 0 }, 0]);
      expect(passing.started.join()).not.toContain("--filter");
    }
  });

  test("says so when phpunit is not installed", async () => {
    const rootDir = project(FILES);
    const [, ...rest] = await command(rootDir, NAMES);
    const res = Bun.spawnSync(["/bin/sh", ...rest], { cwd: rootDir, env: { PATH: rootDir } });
    expect([res.exitCode, res.stderr.toString()]).toEqual([127, "[testfaf] phpunit not found: install it to run these tests\n"]);
  });

  test("counts every summary, and errors, skipped and incomplete tests", async () => {
    await use((d) => {
      const parse = (out: string, exitCode = 0) => d.parseOutput("phpunit", out, "", exitCode);
      expect(parse("ERRORS!\nTests: 9, Assertions: 5, Errors: 1, Failures: 2, Warnings: 1, Skipped: 1, Incomplete: 1, Risky: 1.", 2)).toEqual({ passed: 4, failed: 3, skipped: 2 });
      expect(parse("OK, but some tests have issues!\nTests: 2, Assertions: 2, PHPUnit Deprecations: 1.")).toEqual({ passed: 2, failed: 0, skipped: 0 });
      // Once per file, the last of which crashed.
      expect(parse("OK (2 tests, 2 assertions)\n\nNo tests executed!\n\nOK (1 test, 1 assertion)\nPHP Fatal error: x", 255)).toEqual({ passed: 3, failed: 1, skipped: 0 });
    });
  });
});

test("a filter that matches nothing in a shard is not a failure; a file that did not load is", () => {
  const none = (body: string, exitCode = 1) => matchedNoTests("phpunit", `PHPUnit 13.5.5\n\n${body}\n`, exitCode);
  expect(none("No tests executed!")).toBe(true);
  expect(none("\x1b[30;43mNo tests executed!\x1b[0m")).toBe(true);
  expect(none("There was 1 PHPUnit test runner deprecation:\n\n1) x\n\nNo tests executed!")).toBe(true);

  expect(none("There was 1 PHPUnit error:\n\n1) PTest::testP\nThe data provider is invalid\n\nNo tests executed!", 2)).toBe(false);
  expect(none('There was 1 PHPUnit test runner warning:\n\n1) No tests found in class "ETest".\n\nNo tests executed!')).toBe(false);
  expect(none("There were 2 PHPUnit test runner warnings:\n\n1) x\n\nNo tests executed!")).toBe(false);
  expect(none("No tests executed!\nPHP Fatal error: x", 255)).toBe(false);
  // Started once per file: one had no match, another failed.
  expect(none("No tests executed!\n\nFAILURES!\nTests: 1, Assertions: 1, Failures: 1.")).toBe(false);
  expect(none("Class BaseTest declared in /p/BaseTest.php is abstract")).toBe(false);
});

describe("passes from before every file ran", () => {
  test("cached ones have another key; other runners keep theirs", async () => {
    const of = (runner: RunnerKind) =>
      Effect.runPromise(
        ResultCache.pipe(
          Effect.map((c) => c.computeKey({ snapshotHash: "s", linked: "", runner, files: ["b", "a"], isolation: "process", allFiles: true })),
          Effect.provide(SqliteResultCacheLive.pipe(Layer.provide(Layer.succeed(TestfafDb, new Database(":memory:"))))),
        ),
      );
    const before = (runner: RunnerKind) =>
      Crypto.createHash("sha256")
        .update(JSON.stringify({ v: 4, snapshotHash: "s", linked: "", runner, files: ["a", "b"], filter: "", isolation: "process", allFiles: true, partition: "" }))
        .digest("hex");
    for (const runner of ["phpunit", "pest"] as const) expect(await of(runner)).not.toBe(before(runner));
    expect(await of("bun")).toBe(before("bun"));
  });

  test("an affected run does not rely on a revision they marked green", async () => {
    const dataDir = project({});
    const start = () => {
      const web = makeWebHandler({ dataDir, maxConcurrency: 2 });
      const post = async (path: string, body: unknown) =>
        (await (
          await web.handler(
            new Request(`http://localhost${path}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          )
        ).json()) as any;
      return { post, stop: () => web.dispose() };
    };
    const first = start();
    const sourceDir = project({ ...FILES, "vendor/bin/phpunit": fakePhpunit("9.6.39") });
    const { workspaceId, revisionId } = await first.post("/v0/upload_test", { sourceDir, runner: "phpunit" });
    await first.stop();

    // The data as the old version left it: green, though BTest fails.
    const db = new Database(Path.join(dataDir, "testfaf.db"));
    const green = db.query("INSERT INTO green_runs (revision_id, workspace_id, runner) VALUES (?1, ?2, ?3)");
    for (const runner of ["phpunit", "pest", "bun"]) green.run(revisionId, workspaceId, runner);
    db.exec("PRAGMA user_version = 0");
    db.close();

    const second = start();
    const run = await second.post("/v0/run_test", { workspaceId, mode: "affected", shards: 1 });
    expect([run.ok, run.passed, run.failed, run.totalTestsSelected]).toEqual([false, 2, 1, 3]);
    await second.stop();

    // Only once: a green mark made since is kept, as is any other runner's.
    const greens = () => {
      const after = new Database(Path.join(dataDir, "testfaf.db"));
      const rows = after.query("SELECT runner FROM green_runs ORDER BY runner").all().map((r: any) => r.runner);
      after.close();
      return rows;
    };
    expect(greens()).toEqual(["bun"]);
    const again = new Database(Path.join(dataDir, "testfaf.db"));
    again.query("INSERT INTO green_runs (revision_id, workspace_id, runner) VALUES (?1, ?2, 'phpunit')").run(revisionId, workspaceId);
    again.close();
    const third = start();
    await third.post("/v0/upload_test", { files: { "a.test.ts": "" }, runner: "bun" });
    await third.stop();
    expect(greens()).toEqual(["bun", "phpunit"]);
  });
});
