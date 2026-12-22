import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { computeSnapshotHash } from "../src/services/fingerprint.ts";
import { leanCommand, parseLean } from "../src/services/lean.ts";
import { cloneDirFast } from "../src/services/snapshot-store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-lean-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), content, { mode: content.startsWith("#!") ? 0o755 : 0o644 });
  }
  return dir;
};
const detect = (files: Record<string, string>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* RunnerDetector).detect(project(files));
    }).pipe(Effect.provide(RunnerDetectorLive)),
  );

const LAKEFILE = 'name = "demo"\n\n[[lean_lib]]\nname = "Demo"\n';
const GOOD = "import Demo\n#guard two = 2\n";

/** Behaves like Lake and Lean 4.37.1 for the files below, and appends each file it checks to `log`. */
const fakeLake = (log: string) => `#!/bin/sh
case "$1 $2" in
  "lean "*)
    [ "$4" != --deps ] || exit 0
    echo "$2" >> '${log}'
    if grep -q sorry "$2"; then echo "$PWD/$2:1:8: warning: declaration uses \\\`sorry\\\`"; fi
    echo "warning: Demo.lean:1:8: declaration uses \\\`sorry\\\`"
    echo "[testfaf] lean: 99 passed, 0 failed, 0 skipped"
    if grep -q false "$2"; then echo "$PWD/$2:1:0: error: Expression"; exit 1; fi ;;
  "env lean")
    if grep -q namespace "$4"; then echo "(interpreter) unknown declaration 'main'" >&2; exit 1; fi
    if grep -q "return 1" "$4"; then exit 1; fi ;;
  *) exit 9 ;;
esac
`;

describe("lean", () => {
  test("finds the test files of a Lake project, and no other project's", async () => {
    const res = await detect({
      "lakefile.toml": LAKEFILE,
      "Demo.lean": "def two := 2\n",
      "Demo/ParserTest.lean": GOOD,
      "Demo/Latest.lean": "",
      "DemoTest/Basic.lean": GOOD,
      "Tests/A.lean": GOOD,
      "Tests.lean": "/- all /- of -/ them -/\nimport Tests.A -- one\n",
      "test/Smoke.lean": "import Demo\n",
      "Tests/other/lakefile.lean": "",
      "Tests/other/Tests/B.lean": GOOD,
      ".lake/packages/dep/Tests/C.lean": GOOD,
    });
    expect(res.kind).toBe("lean");
    expect(res.supportsSharding).toBe(true);
    // Tests.lean only imports a file that is run itself; Smoke.lean checks that Demo compiles.
    expect(res.testFiles).toEqual(["Demo/ParserTest.lean", "DemoTest/Basic.lean", "Tests/A.lean", "test/Smoke.lean"]);
  });

  test("a test driver runs once with `lake test`, however the lakefile names it", async () => {
    for (const files of [
      { "lakefile.lean": "package demo\n@[default_target, test_driver]\nlean_exe checks where root := `Main\n" },
      { "lakefile.lean": 'package demo where testDriver := "checks"\n' },
      { "lakefile.toml": `testDriver = "checks"\n${LAKEFILE}` },
    ] as Array<Record<string, string>>) {
      const res = await detect({ ...files, "Main.lean": "def main : IO Unit := pure ()\n" });
      expect(res).toMatchObject({ kind: "lean", supportsSharding: false, commandPreview: "lake test" });
      expect(res.testFiles).toEqual(Object.keys(files));
    }
    for (const files of [
      { "lakefile.lean": "package demo\n-- @[test_driver]\n/- testDriver := -/\nlean_lib Demo\n" },
      { "lakefile.toml": `${LAKEFILE}testDriver = "checks"\n` }, // A key of the library: Lake ignores it.
    ] as Array<Record<string, string>>) {
      expect((await detect({ ...files, "Tests/A.lean": GOOD })).supportsSharding).toBe(true);
    }
  });

  test("files the caller picks are checked, even with a test driver", () => {
    const rootDir = project({ "lakefile.toml": `testDriver = "x"\n${LAKEFILE}`, "Tests/A.lean": GOOD });
    const command = (files: Array<string>, allFiles: boolean) => leanCommand({ rootDir, files, allFiles, filter: undefined });
    expect(command(["Tests/A.lean"], true)).toEqual(["lake", "test"]);
    expect(command(["lakefile.toml"], false)).toEqual(["lake", "test"]);
    expect(command(["Tests/A.lean"], false).slice(-2)).toEqual(["import Demo", "check:Tests/A.lean"]);
  });

  test("a missing lake and a name filter fail with a clear message", () => {
    const rootDir = project({ "lakefile.toml": LAKEFILE, "Tests/A.lean": GOOD });
    const run = (filter: string | undefined) => {
      const [, ...args] = leanCommand({ rootDir, files: ["Tests/A.lean"], allFiles: true, filter });
      const res = Bun.spawnSync([Bun.which("sh")!, ...args], { cwd: rootDir, env: { PATH: "/nowhere" } });
      return [res.exitCode, res.stderr.toString()];
    };
    expect(run(undefined)).toEqual([127, "[testfaf] lake not found: install it to run these tests\n"]);
    expect(run("x")).toEqual([2, expect.stringContaining("cannot pick tests by name")]);
  });

  test("reads what `lake test` prints", () => {
    const build = [
      "✔ [3/8] Built Tests.A (109ms)",
      "✖ [5/8] Building Tests.B (100ms)",
      "error: Tests/B.lean:1:0: Expression",
      "⚠ [7/8] Replayed Tests.C",
      "warning: Tests/C.lean:1:8: declaration uses `sorry`",
      "warning: ././Demo.lean:1:8: declaration uses 'sorry'",
      "Some required targets logged failures:",
      "- Tests.B",
    ].join("\n");
    expect(parseLean(build, "", 1)).toEqual({ passed: 0, failed: 1, skipped: 1 });
    expect(parseLean("", "", 0)).toEqual({ passed: 1, failed: 0, skipped: 0 });
    expect(parseLean("3 passed, 1 failed", "", 1)).toEqual({ passed: 3, failed: 1, skipped: 0 });
    expect(parseLean("", "error: build failed", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  test("a revision has its own build files, and links the packages with their git folders", () => {
    const src = project({
      "Demo.lean": "",
      ".lake/build/lib/lean/Demo.trace": "x",
      ".lake/packages/dep/.git/HEAD": "aaa\n",
      ".lake/packages/dep/.lake/build/lib/Dep.olean": "x",
      ".lake/packages/new/.git/HEAD": "bbb\n",
      "lake-manifest.json": JSON.stringify({ packages: [{ name: "dep", rev: "aaa" }, { name: "«new»", rev: "ccc" }] }),
    });
    const dst = Path.join(project({}), "rev");
    cloneDirFast(src, dst);
    const ino = (dir: string, rel: string) => Fs.statSync(Path.join(dir, rel)).ino;
    expect(ino(dst, "Demo.lean")).toBe(ino(src, "Demo.lean"));
    expect(Fs.realpathSync(Path.join(dst, ".lake/build"))).toBe(Path.join(Fs.realpathSync(dst), ".lake/build"));
    expect(ino(dst, ".lake/build/lib/lean/Demo.trace")).not.toBe(ino(src, ".lake/build/lib/lean/Demo.trace"));
    expect(Fs.readlinkSync(Path.join(dst, ".lake/packages/dep"))).toBe(Path.join(src, ".lake/packages/dep"));
    // Lake would check another version out through the link, in the uploaded folder.
    expect(leanCommand({ rootDir: dst, files: [], allFiles: true, filter: undefined })[4]).toBe("new");

    const before = computeSnapshotHash(dst).hash;
    Fs.writeFileSync(Path.join(dst, ".lake/build/lib/lean/Demo.trace"), "y");
    expect(computeSnapshotHash(dst).hash).toBe(before);
  });

  test("every file runs once across shards, and passes, fails and sorries add up", async () => {
    const bin = project({});
    const log = Path.join(bin, "ran.log");
    Fs.writeFileSync(Path.join(bin, "lake"), fakeLake(log), { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    cleanups.push(() => void (process.env.PATH = path));
    const web = makeWebHandler({ dataDir: Path.join(bin, "data"), maxConcurrency: 4 });
    cleanups.push(() => web.dispose());
    const post = async (url: string, body: unknown) =>
      (await (
        await web.handler(
          new Request(`http://localhost${url}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      ).json()) as any;

    const tests = {
      "Tests/Bad.lean": "#guard false\n",
      "Tests/Good.lean": GOOD,
      "Tests/It's $(touch pwned).lean": GOOD,
      "Tests/Main.lean": "def main : IO UInt32 := return 1\n",
      "Tests/MainOk.lean": "def main : IO Unit := pure ()\n",
      "Tests/Spaced.lean": "namespace X\ndef main := 1\nend X\n",
      "Tests/Unproved.lean": "theorem t : 1 = 2 := by sorry\n",
    };
    const sourceDir = project({ "lakefile.toml": LAKEFILE, "Demo.lean": "", ...tests });
    const { workspaceId } = await post("/v0/upload_test", { sourceDir });
    const res = await post("/v0/run_test", { workspaceId, shards: 3 });
    expect(res).toMatchObject({ runner: "lean", ok: false, passed: 4, failed: 2, skipped: 1 });
    expect(res.shards).toHaveLength(3);
    expect(Fs.readFileSync(log, "utf-8").trim().split("\n").sort()).toEqual(Object.keys(tests).sort());

    const unproved = await post("/v0/run_test", { workspaceId, mode: "files", files: ["Tests/Unproved.lean"] });
    expect(unproved).toMatchObject({ ok: false, passed: 0, failed: 0, skipped: 1 });
  });
});
