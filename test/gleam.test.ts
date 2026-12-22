import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { makeWebHandler } from "../src/server.ts";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { gleamCounts } from "../src/services/gleam.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const tempDir = (files: Record<string, string> = {}) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-gleam-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), content);
  }
  return dir;
};
const start = () => {
  const web = makeWebHandler({ dataDir: tempDir(), maxConcurrency: 4 });
  cleanups.push(() => web.dispose());
  return async (path: string, body: unknown) =>
    (await (
      await web.handler(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    ).json()) as any;
};
const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const parse = (stdout: string, stderr: string, exitCode: number) =>
  detector.parseOutput("gleam", stdout, stderr, exitCode);

/** Puts a `gleam` on PATH that writes to `build/` and manifest.toml, as the real one does, then runs `body`. */
const fakeGleam = (body: string) => {
  const bin = tempDir({
    gleam: `#!/bin/sh\necho "args: $*"\nmkdir -p build/dev && cp src/app.gleam build/dev/app\necho rewritten > manifest.toml\n${body}\n`,
  });
  Fs.chmodSync(Path.join(bin, "gleam"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  cleanups.push(() => void (process.env.PATH = path));
};
const project = {
  "gleam.toml": 'name = "app"\nversion = "1.0.0"\n',
  "manifest.toml": "original\n",
  "src/app.gleam": "// good\n",
  "test/app_test.gleam": "",
  "test/sub/deep_test.gleam": "",
  "test/app_test_ffi.erl": "",
  "test/helper.mjs": "",
};

// Copied from gleam 1.19.2 on OTP 29.2.1 and Node 26, with gleeunit 1.11.0, unitest 2.0.0 and startest 0.8.0.
describe("Gleam output", () => {
  test("gleeunit", () => {
    expect(parse("\x1b[32m.\x1b[39m\x1b[32m\n3 passed, no failures\x1b[39m\n", "", 0)).toEqual({ passed: 3, failed: 0, skipped: 0 });
    expect(parse("\x1b[31m\n0 passed, 3 failures\x1b[39m\n", "", 1)).toEqual({ passed: 0, failed: 3, skipped: 0 });
    expect(parse("\x1b[33m\n2 passed, 0 failures, 1 skipped\x1b[39m\n", "", 0)).toEqual({ passed: 2, failed: 0, skipped: 1 });
    // A test printed the first line.
    expect(parse("9 passed, no failures\n.\n1 passed, no failures\n", "", 0).passed).toBe(1);
  });

  test("unitest and startest", () => {
    const unitest = "\x1b[31m2 passed, 1 failure\x1b[39m\x1b[33m, 1 skipped\x1b[39m\nFinished in 6ms\nSeed: 1\n\nFailures:\n";
    expect(parse(unitest, "", 1)).toEqual({ passed: 2, failed: 1, skipped: 1 });
    const startest = "\x1b[2m\x1b[37m     Tests: \x1b[39m\x1b[22m\x1b[92m2 passed\x1b[39m | \x1b[33m1 skipped\x1b[39m | \x1b[91m1 failed\x1b[39m \x1b[90m(4)\x1b[39m\n";
    expect(parse(startest, "", 1)).toEqual({ passed: 2, failed: 1, skipped: 1 });
  });

  test("an empty suite has no counts, whatever the exit code", () => {
    const none = { passed: 0, failed: 0, skipped: 0 };
    for (const [stdout, stderr] of [
      ["\nNo tests found!\n", ""],
      ["Running 0 tests\nTest Files: 0\n     Tests:  (0)\n", ""],
      ["", "    Running app_test.main\nWarning: no tests found in test/\n"],
    ] as const) {
      expect(gleamCounts(`${stdout}\n${stderr}`)).toEqual(none);
      expect(matchedNoTests("gleam", `${stdout}\n${stderr}`, 1)).toBe(true);
    }
  });

  test("code that does not compile fails; a test program without a summary counts as one test", () => {
    expect(parse("", "error: Type mismatch\n", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(matchedNoTests("gleam", "error: Type mismatch\n", 1)).toBe(false);
    expect(parse("done\n", "", 0)).toEqual({ passed: 1, failed: 0, skipped: 0 });
    // Green tests, then a crash.
    expect(parse("1 passed, no failures\n", "", 1)).toEqual({ passed: 1, failed: 1, skipped: 0 });
  });
});

describe("Gleam runs", () => {
  test("is found from gleam.toml, also next to a bun.lock, and is never sharded", async () => {
    const dir = tempDir({ ...project, "bun.lock": "", "package.json": "{}" });
    const found = await Effect.runPromise(detector.detect(dir));
    expect(found.kind).toBe("gleam");
    expect(found.supportsSharding).toBe(false);
    expect(found.testFiles).toEqual(["test/app_test.gleam", "test/app_test_ffi.erl", "test/sub/deep_test.gleam"]);
  });

  test("builds apart from the uploaded folder and from other revisions", async () => {
    fakeGleam(`cat build/packages/dep/v; grep -q good build/dev/app && { echo "3 passed, no failures"; exit 0; }
echo "2 passed, 1 failures"; exit 1`);
    const sourceDir = tempDir({ ...project, "build/packages/dep/v": "dep v1\n", "build/dev/app": "the user's own\n" });
    const post = start();
    const { workspaceId, revisionId } = await post("/v0/upload_test", { sourceDir });

    const green = await post("/v0/run_test", { workspaceId, mode: "all", shards: 4 });
    expect(green).toMatchObject({ ok: true, passed: 3, failed: 0 });
    expect(green.shards).toHaveLength(1);
    expect(green.shards[0].stdout).toContain("args: test\ndep v1");
    expect((await post("/v0/run_test", { workspaceId, mode: "all" })).cachedShards).toBe(1);

    const bad = await post("/v0/modify_test", { workspaceId, files: { "src/app.gleam": "// broken\n" } });
    expect(bad.revisionId).not.toBe(revisionId);
    const red = await post("/v0/run_test", { workspaceId, revisionId: bad.revisionId, mode: "affected" });
    expect(red).toMatchObject({ ok: false, passed: 2, failed: 1 });
    // The first revision still builds from its own files.
    expect((await post("/v0/run_test", { workspaceId, revisionId, mode: "all", noCache: true })).ok).toBe(true);

    expect(Fs.readFileSync(Path.join(sourceDir, "build/dev/app"), "utf-8")).toBe("the user's own\n");
    expect(Fs.readFileSync(Path.join(sourceDir, "manifest.toml"), "utf-8")).toBe("original\n");
  });

  test("says so when a filter cannot be applied, and an empty suite is not green", async () => {
    fakeGleam(`echo "No tests found!"; exit 1`);
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { files: project });
    const res = await post("/v0/run_test", { workspaceId, mode: "all", filter: "one" });
    expect(res.shards[0].stderr).toContain("gleam test cannot pick tests by name or file");
    const all = await post("/v0/run_test", { workspaceId, mode: "all" });
    expect(all).toMatchObject({ ok: false, passed: 0, failed: 0 });
    expect(all.shards[0].stderr).not.toContain("cannot pick");
    expect(all.message).toContain("No tests ran");
  });
});
