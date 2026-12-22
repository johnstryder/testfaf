import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { RunnerDetector, RunnerDetectorLive, walkFiles } from "../src/services/detector.ts";
import { cloneDirFast } from "../src/services/snapshot-store.ts";
import { parseSwiftOutput, swiftCommand, swiftSelection, swiftTestFiles } from "../src/services/swift.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-swift-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), content);
  }
  return dir;
};
const discover = (dir: string) => swiftTestFiles(dir, walkFiles(dir));

const PACKAGE = {
  "Package.swift": "// swift-tools-version: 6.0\n",
  "Sources/Calc/Calc.swift": "public func add(_ a: Int, _ b: Int) -> Int { a + b }\n",
  "Tests/CalcTests/AddXCTests+More.swift": "import XCTest\nextension AddXCTests {\n  func testFromExtension() {}\n}\n",
  "Tests/CalcTests/AddXCTests.swift":
    "import XCTest\nclass BaseCase: XCTestCase { func testInherited() {} }\nfinal class AddXCTests: BaseCase { func testAdd() {} }\nenum Outer { final class NestedXCTests: XCTestCase { func testNested() {} } }\n",
  "Tests/CalcTests/ChildOnly.swift": "final class ChildOnly: BaseCase {}\n",
  "Tests/CalcTests/SuiteTests.swift": "import Testing\nstruct SuiteTests { @Test func one() {} }\n",
  "Tests/OtherTests/AddXCTests.swift": "import XCTest\nfinal class AddXCTests: XCTestCase { func testOther() {} }\n",
  "Tests/OtherTests/OtherSuite.swift": "import Testing\n@Test func free() {}\n",
};
/** The ids `swift test` matches its filters against, for the package above. */
const IDS = [
  "CalcTests.BaseCase/testInherited",
  "CalcTests.AddXCTests/testInherited",
  "CalcTests.AddXCTests/testAdd",
  "CalcTests.AddXCTests/testFromExtension",
  "CalcTests.Outer.NestedXCTests/testNested",
  "CalcTests.ChildOnly/testInherited",
  "CalcTests.SuiteTests/one()/SuiteTests.swift:2:23",
  "OtherTests.AddXCTests/testOther",
  "OtherTests.free()/OtherSuite.swift:2:2",
];
const picked = (args: ReadonlyArray<string>) => {
  const of = (flag: string) => args.flatMap((a, i) => (args[i - 1] === flag ? [new RegExp(a)] : []));
  const [filters, skips] = [of("--filter"), of("--skip")];
  return IDS.filter((id) => (filters.length === 0 || filters.some((r) => r.test(id))) && !skips.some((r) => r.test(id)));
};

describe("Swift packages", () => {
  test("files with tests are found; helpers, nested packages and .build are not", () => {
    const dir = project({
      ...PACKAGE,
      "Tests/CalcTests/Helpers.swift": "import XCTest\nfunc makeThing() {}\n",
      "Sources/Calc/Probe.swift": "func testConnection() {}\n",
      "Custom/Spec.swift": "@testable import Calc\nimport Testing\n@Test func here() {}\n",
      "Tools/Gen/Package.swift": "",
      "Tools/Gen/Tests/GenTests/GenTests.swift": "import Testing\n@Test func gen() {}\n",
      ".build/checkouts/dep/Tests/DepTests/DepTests.swift": "import Testing\n@Test func dep() {}\n",
    });
    expect(discover(dir)).toEqual([
      "Custom/Spec.swift",
      "Tests/CalcTests/AddXCTests+More.swift",
      "Tests/CalcTests/AddXCTests.swift",
      "Tests/CalcTests/SuiteTests.swift",
      "Tests/OtherTests/AddXCTests.swift",
      "Tests/OtherTests/OtherSuite.swift",
    ]);
  });

  test("a package is detected as a suite that can be sharded", async () => {
    const found = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* RunnerDetector).detect(project(PACKAGE));
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
    expect([found.kind, found.supportsSharding, found.testFiles.length]).toEqual(["swift-test", true, 5]);
  });

  test("however the files are split, every test runs in exactly one shard", () => {
    const dir = project(PACKAGE);
    const suite = discover(dir);
    for (let count = 1; count <= suite.length; count++) {
      for (let turn = 0; turn < suite.length; turn++) {
        const shards = Array.from({ length: count }, (_, s) => suite.filter((_, i) => (i + turn) % count === s));
        const ran = shards.flatMap((files) => picked(swiftSelection({ rootDir: dir, files, suite, filter: undefined })));
        expect(ran.sort()).toEqual([...IDS].sort());
        const adds = shards.flatMap((files) => picked(swiftSelection({ rootDir: dir, files, suite, filter: "testAdd|free" })));
        expect(adds.sort()).toEqual(["CalcTests.AddXCTests/testAdd", "OtherTests.free()/OtherSuite.swift:2:2"]);
      }
    }
  });

  test("picked files run their own tests only", () => {
    const dir = project(PACKAGE);
    const only = (...files: Array<string>) => picked(swiftSelection({ rootDir: dir, files, suite: null, filter: undefined }));
    expect(only("Tests/CalcTests/SuiteTests.swift")).toEqual(["CalcTests.SuiteTests/one()/SuiteTests.swift:2:23"]);
    expect(only("Tests/CalcTests/ChildOnly.swift")).toEqual(["CalcTests.ChildOnly/testInherited"]);
    expect(only("Tests/CalcTests/Missing.swift")).toEqual([]);
  });

  /** Runs the shard command with a stand-in for `swift`: a shell script given the subcommand and its arguments. */
  const runWith = async (dir: string, swift: string, shards = 1) => {
    const bin = project({ swift: `#!/bin/sh\necho "$@" >>"$CALLS"\n${swift}\n` });
    Fs.chmodSync(Path.join(bin, "swift"), 0o755);
    const calls = Path.join(bin, "calls");
    const runs = await Promise.all(
      Array.from({ length: shards }, async () => {
        const proc = Bun.spawn(swiftCommand([]), {
          cwd: dir,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin, CALLS: calls },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { stdout, stderr, exitCode, counts: parseSwiftOutput(`${stdout}\n${stderr}`, exitCode) };
      }),
    );
    return { runs, calls: Fs.readFileSync(calls, "utf-8").trim().split("\n") };
  };

  test("XCTest and Swift Testing results are counted together, by test", async () => {
    const { runs } = await runWith(
      project(PACKAGE),
      `[ "$1" = test ] || exit 0
printf "Another instance of SwiftPM (PID: 1) is already running" >&2
cat <<'OUT'
Test Case 'AXTests.testFine' started at 2026-12-22 10:43:57.984
no newlineTest Case 'AXTests.testFine' passed (0.0 seconds)
/p/AXTests.swift:4: error: AXTests.testTwoBadAsserts : XCTAssertEqual failed: ("1") is not equal to ("2") -
/p/AXTests.swift:4: error: AXTests.testTwoBadAsserts : XCTAssertEqual failed: ("1") is not equal to ("3") -
Test Case 'AXTests.testTwoBadAsserts' failed (0.0 seconds)
Test Case 'AXTests.testSkipped' skipped (0.0 seconds)
	 Executed 3 tests, with 1 test skipped and 2 failures (0 unexpected) in 0.0 (0.0) seconds
◇ Test run started.
➜ Test off() skipped: "not yet"
✘ Test bad() recorded an issue at BTests.swift:3:20: Expectation failed: one() == 2
✘ Test bad() failed after 0.001 seconds with 1 issue.
✔ Test "it passed after all" with 3 test cases passed after 0.001 seconds.
━ Test known() passed after 0.001 seconds with 1 known issue.
➜ Test cancelled() was cancelled after 0.001 seconds: "stop"
✔ Suite Inner passed after 0.001 seconds.
✘ Test run with 5 tests in 1 suite failed after 0.001 seconds with 2 issues.
OUT
exit 1`,
    );
    expect(runs[0]!.exitCode).toBe(1);
    expect(runs[0]!.counts).toEqual({ passed: 3, failed: 2, skipped: 3 });
  });

  test("a crash or code that does not build is a failure; a run without tests counts none", async () => {
    const crash = await runWith(project(PACKAGE), `[ "$1" = test ] || exit 0\necho "Test Case 'A.testA' passed (0.0 seconds)"\nexit 1`);
    expect(crash.runs[0]!.counts).toEqual({ passed: 1, failed: 1, skipped: 0 });

    const broken = await runWith(project(PACKAGE), `echo "D.swift:2:20: error: cannot find 'nope' in scope"\nexit 1`);
    expect(broken.runs[0]!.exitCode).toBe(2);
    expect(broken.runs[0]!.stderr).toContain("cannot find 'nope' in scope");
    expect(broken.runs[0]!.counts).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(broken.calls.filter((c) => c.startsWith("test"))).toEqual([]);

    const none = await runWith(project(PACKAGE), "exit 0");
    expect(none.runs[0]!.counts).toEqual({ passed: 0, failed: 0, skipped: 0 });
  });

  test("the build leaves the Package.resolved of the revision it was linked from alone", async () => {
    const parent = project({ "Package.resolved": "parent" });
    const dir = project(PACKAGE);
    Fs.linkSync(Path.join(parent, "Package.resolved"), Path.join(dir, "Package.resolved"));
    await runWith(dir, "echo child >Package.resolved");
    expect(Fs.readFileSync(Path.join(dir, "Package.resolved"), "utf-8")).toBe("child\n");
    expect(Fs.readFileSync(Path.join(parent, "Package.resolved"), "utf-8")).toBe("parent");
  });

  test.skipIf(!Bun.which("flock"))("shards that wait for a build use it, and a later run builds again", async () => {
    const dir = project(PACKAGE);
    const slow = `[ "$1" = test ] || sleep 0.3`;
    const builds = (calls: Array<string>) => calls.filter((c) => c.startsWith("build")).length;
    // The first shard's build may have started before the others arrived; the second one did not.
    expect(builds((await runWith(dir, slow, 6)).calls)).toBeLessThanOrEqual(2);
    expect(builds((await runWith(dir, slow)).calls)).toBe(1);
  });

  test("an uploaded copy of a package leaves its .build behind, and no one else's", () => {
    const src = project({ ...PACKAGE, ".build/debug.yaml": "", "web/.build/app.js": "" });
    const dst = Path.join(project({}), "copy");
    cloneDirFast(src, dst, true);
    expect(Fs.existsSync(Path.join(dst, ".build"))).toBe(false);
    expect(Fs.existsSync(Path.join(dst, "web/.build/app.js"))).toBe(true);
  });
});
