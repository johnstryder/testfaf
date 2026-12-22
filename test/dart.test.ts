import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { dartCommand, parseDartCounts } from "../src/services/dart.ts";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-dart-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), content);
  }
  return dir;
};
const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const detect = (files: Record<string, string>) => Effect.runPromise(detector.detect(project(files)));

const DART = "name: a\ndev_dependencies:\n  test: ^1.25.0\n";
const FLUTTER = "name: a\ndependencies:\n  flutter:\n    sdk: flutter\n";

describe("detection", () => {
  test("a pubspec.yaml is a Dart package, and one that uses the Flutter SDK a Flutter package", async () => {
    const files = {
      "test/a_test.dart": "",
      "test/helper.dart": "",
      // walkFiles skips these folders, but the tools do not.
      "test/fixtures/b_test.dart": "",
      "test/build/c_test.dart": "",
      "integration_test/app_test.dart": "",
      "packages/other/test/d_test.dart": "",
    };
    const tests = ["test/a_test.dart", "test/build/c_test.dart", "test/fixtures/b_test.dart"];
    expect(await detect({ "pubspec.yaml": DART, ...files })).toMatchObject({ kind: "dart-test", supportsSharding: true, testFiles: tests });
    expect(await detect({ "pubspec.yaml": FLUTTER, ...files })).toMatchObject({ kind: "flutter-test", supportsSharding: false, testFiles: tests });
    // Only a version limit, and a comment.
    expect((await detect({ "pubspec.yaml": `${DART}# sdk: flutter\nenvironment:\n  flutter: ">=3.0.0"\n` })).kind).toBe("dart-test");
  });

  test("dart_test.yaml picks the files of dart test, not those of flutter test", async () => {
    const files = {
      "dart_test.yaml": 'paths: [test/unit, test/one.dart, ../out]\nfilename: "*_spec.dart"\n',
      "test/unit/a_spec.dart": "",
      "test/unit/b_test.dart": "",
      "test/one.dart": "",
      "test/c_test.dart": "",
    };
    expect((await detect({ "pubspec.yaml": DART, ...files })).testFiles).toEqual(["test/one.dart", "test/unit/a_spec.dart"]);
    expect((await detect({ "pubspec.yaml": FLUTTER, ...files })).testFiles).toEqual(["test/c_test.dart", "test/unit/b_test.dart"]);
  });
});

describe("counts", () => {
  test("come from the last summary", () => {
    expect(parseDartCounts("00:00 +1: a\n5 failed noise\n00:00 +3 ~1: All tests passed!")).toEqual({ passed: 3, failed: 0, skipped: 1 });
    expect(parseDartCounts("+3 ~1: 1 skipped test.\n+3 ~1: All other tests passed!")).toEqual({ passed: 3, failed: 0, skipped: 1 });
    expect(parseDartCounts("00:01 +0 ~2: All tests skipped.")).toEqual({ passed: 0, failed: 0, skipped: 2 });
    expect(parseDartCounts("00:01 +3 ~1 -2: Some tests failed.\n\nFailing tests:\n  test/c_test.dart: fails")).toEqual({ passed: 3, failed: 2, skipped: 1 });
    expect(parseDartCounts("00:00 +1: All tests passed! (a test's name)")).toBeNull();
  });

  test("exit code 79 means that no test ran", () => {
    for (const runner of ["dart-test", "flutter-test"] as const) {
      expect(matchedNoTests(runner, "No tests ran.", 79)).toBe(true);
      expect(matchedNoTests(runner, "00:00 +0 -1: Some tests failed.", 1)).toBe(false);
      expect(detector.parseOutput(runner, "No tests ran.", "", 79)).toEqual({ passed: 0, failed: 0, skipped: 0 });
      expect(detector.parseOutput(runner, "", "pub get failed", 2)).toEqual({ passed: 0, failed: 1, skipped: 0 });
    }
  });
});

describe("command", () => {
  /** Runs the command with a `dart` and `flutter` that log their arguments and then run `body`. */
  const run = (dir: string, opts: Parameters<typeof dartCommand>[0], body: string) => {
    const bin = project({});
    for (const tool of ["dart", "flutter"]) {
      Fs.writeFileSync(Path.join(bin, tool), `#!/bin/sh\necho "$@" >>"${dir}/calls"\n${body}\n`, { mode: 0o755 });
    }
    const p = Bun.spawnSync(dartCommand(opts), { cwd: dir, env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: Os.tmpdir() } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const base = { files: ["test/a_test.dart"], filter: undefined, jobs: 4 };

  test("resolves the packages once, in copies of its own", () => {
    const dir = project({ "pubspec.lock": "old", ".dart_tool/package_config.json": "old", "build/x": "old" });
    const parent = project({});
    Fs.linkSync(Path.join(dir, "pubspec.lock"), Path.join(parent, "lock"));
    Fs.linkSync(Path.join(dir, ".dart_tool/package_config.json"), Path.join(parent, "config"));
    Fs.renameSync(Path.join(dir, "build"), Path.join(parent, "build"));
    Fs.symlinkSync(Path.join(parent, "build"), Path.join(dir, "build"));
    const pubGet = `[ "$1" = pub ] && { echo new >pubspec.lock; echo new >.dart_tool/package_config.json; mkdir -p build; echo new >build/x; }; exit 0`;

    for (let i = 0; i < 2; i++) expect(run(dir, { ...base, runner: "flutter-test", filter: "a b" }, pubGet).code).toBe(0);
    expect(Fs.readFileSync(Path.join(dir, "calls"), "utf-8").trim().split("\n")).toEqual([
      "pub get",
      ...Array(2).fill("test --no-pub --no-color --reporter=expanded --concurrency=4 --name=a b test/a_test.dart"),
    ]);
    expect(Fs.readFileSync(Path.join(dir, "pubspec.lock"), "utf-8")).toBe("new\n");
    for (const file of ["lock", "config", "build/x"]) expect(Fs.readFileSync(Path.join(parent, file), "utf-8")).toBe("old");
  });

  test("keeps the exit code, and repeats the summary and failures of a long output", () => {
    const body = `[ "$1" = pub ] && exit 0
awk 'BEGIN { for (i = 0; i < 3000; i++) print "00:00 +" i ": test/a_test.dart: a test with quite a long name" }'
echo "00:01 +3000 -1: test/a_test.dart: bad [E]"; echo "  Expected: <5>"; echo "00:01 +3000 -1: next"; echo "00:01 +3000 -1: Some tests failed."; exit 1`;
    expect(run(project({}), { ...base, runner: "dart-test" }, body)).toMatchObject({
      code: 1,
      err: "00:01 +3000 -1: test/a_test.dart: bad [E]\n  Expected: <5>\n00:01 +3000 -1: Some tests failed.\n",
    });
  });

  test("a failed pub get fails the shard, and is tried again", () => {
    const dir = project({});
    for (let i = 0; i < 2; i++) {
      const r = run(dir, { ...base, runner: "dart-test" }, `[ "$1" = pub ] && { echo "no such package"; exit 65; }; exit 0`);
      expect(r).toMatchObject({ code: 2, err: "[testfaf] dart pub get failed:\nno such package\n" });
    }
  });
});
