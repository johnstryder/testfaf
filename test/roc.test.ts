import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { RunnerDetector, RunnerDetectorLive, type RunnerDetectorService } from "../src/services/detector.ts";

const dirs: Array<string> = [];
afterAll(() => dirs.forEach((d) => Fs.rmSync(d, { recursive: true, force: true })));

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-roc-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, name)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, name), text);
  }
  return dir;
};

const detector: RunnerDetectorService = Effect.runSync(
  Effect.gen(function* () {
    return yield* RunnerDetector;
  }).pipe(Effect.provide(RunnerDetectorLive)),
);
const parse = (out: string, code: number) => detector.parseOutput("roc-test", out, "", code);

describe("roc-test", () => {
  test("finds the files that hold expects, importers first, and does not shard", async () => {
    const dir = project({
      "package/Shared.roc": "Shared :: {}.{\n\tone = 1\n\n\texpect Shared.one == 1\n}\n",
      "package/main.roc": "package [Shared] {}\n\nexpect 1 == 1\n",
      "package/NoTests.roc": "# expect nothing\nNoTests :: {}.{\n\texpected = 1\n}\n",
      "a-test.roc": "expect {\n\t1 == 1\n}\n",
      "notes.md": "expect 1 == 1\n",
    });
    const found = await Effect.runPromise(detector.detect(dir));
    expect(found.kind).toBe("roc-test");
    expect(found.testFiles).toEqual(["package/main.roc", "a-test.roc", "package/Shared.roc"]);
    expect(found.supportsSharding).toBe(false);
  });

  test("a Roc project without expects has no roc-test suite", async () => {
    const dir = project({ "main.roc": "app [main!] {}\n" });
    expect((await Effect.runPromise(detector.detect(dir))).suites.map((s) => s.kind)).not.toContain("roc-test");
    expect((await Effect.runPromise(detector.detect(dir, "roc-test"))).testFiles).toEqual([]);
  });

  test("counts an expect once when two files import its module", () => {
    const out = [
      "PASS: a-test.roc:3",
      "PASS: Shared.roc:6",
      "All (2) tests passed in 1.6 ms.",
      "PASS: b test.roc:3",
      "PASS: Shared.roc:6",
      "All (2) tests passed in 1.1 ms.",
    ].join("\n");
    expect(parse(out, 0)).toEqual({ passed: 3, failed: 0, skipped: 0 });
    expect(parse("All (0) tests passed in 3.3 ms.", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
  });

  test("counts failed expects, compile errors, and runs that report nothing", () => {
    const failed = `PASS: x/fail.roc:4

── ✗ fail ─────────────────────────────────────────────────────── x/fail.roc:3:1

expect Shared.double(5) == 11
              |         |
              10        False

Ran 2 tests in 8.7 ms.:
    1 passed
    1 failed
    0 compiler errors`;
    expect(parse(failed, 1)).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(parse(`${failed}\n${failed}`, 1)).toEqual({ passed: 1, failed: 1, skipped: 0 });
    // One expect with two errors in it is one failed test.
    const broken = "── ✗ does not exist ──── bad.roc:1:8\n── ✗ does not exist ──── bad.roc:1:20\nRan 2 tests in 7.8 ms.:\n    1 passed\n    0 failed\n    1 compiler errors\nCompilation failed with 2 errors.";
    expect(parse(`PASS: bad.roc:2\n${broken}`, 1)).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(parse("Segmentation fault", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  // A stub that reports what the real `roc test --verbose` prints for these files.
  const stub = `#!/bin/sh
[ "$1 $2" = "test --verbose" ] || exit 9
echo "ran $3" >> ran.log
echo "PASS: $3:1"
case "$3" in
  "a b.roc") echo "PASS: Shared.roc:6" ;;
  fail.roc) echo "── ✗ fail ──── fail.roc:3:1" >&2; exit 1 ;;
esac`;
  const run = (files: ReadonlyArray<string>, opts: { filter?: string; roc?: boolean } = {}) => {
    const dir = project({ "bin/roc": stub, "ran.log": "" });
    Fs.chmodSync(Path.join(dir, "bin/roc"), 0o755);
    const { cmd } = detector.buildShardCommand({
      rootDir: dir, runner: "roc-test", files, shardIndex: 0, shardCount: 1,
      ...(opts.filter ? { filter: opts.filter } : {}),
    });
    const sh = Bun.which("sh")!;
    const PATH = opts.roc === false ? Path.join(dir, "none") : `${dir}/bin:${process.env.PATH}`;
    const p = Bun.spawnSync([sh, ...cmd.slice(1)], { cwd: dir, env: { PATH } });
    return {
      code: p.exitCode,
      out: p.stdout.toString(),
      err: p.stderr.toString(),
      ran: Fs.readFileSync(Path.join(dir, "ran.log"), "utf-8").split("\n").filter(Boolean),
    };
  };

  test("runs each file, passes over one already covered, and goes on after a failure", () => {
    const r = run(["fail.roc", "./a b.roc", "z.roc", "Shared.roc"]);
    expect(r.ran).toEqual(["ran fail.roc", "ran a b.roc", "ran z.roc"]);
    expect(r.code).toBe(1);
    expect(detector.parseOutput("roc-test", r.out, r.err, r.code)).toEqual({ passed: 4, failed: 1, skipped: 0 });
    expect(run(["z.roc"]).code).toBe(0);
  });

  test("says so when roc is missing, or when a name filter is asked for", () => {
    const missing = run(["z.roc"], { roc: false });
    expect(missing.code).toBe(127);
    expect(missing.err).toContain("roc not found");
    const filtered = run(["z.roc"], { filter: "adds" });
    expect(filtered.code).toBe(2);
    expect(filtered.err).toContain("have no names");
    expect(filtered.ran).toEqual([]);
  });
});
