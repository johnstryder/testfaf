import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { hasOdinTest, odinCommand, odinCounts, odinPackagesOf, odinTestPackages } from "../src/services/odin.ts";
import { makeWebHandler } from "../src/server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-odin-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), content);
  }
  return dir;
};
const TEST = "@(test)\nworks :: proc(t: ^testing.T) {}\n";

describe("Odin", () => {
  test("a test is found by its attribute, not in comments or strings", () => {
    for (const yes of ["@(test)", "@test", "@( test )", "@(require, test)", '@(test, optimization_mode="none")', '@(deprecated="a)", test)', "/* a /* b */ c */ @(test)"]) {
      expect([yes, hasOdinTest(`${yes}\nx :: proc(t: ^testing.T) {}`)]).toEqual([yes, true]);
    }
    for (const no of ["// @(test)", "/* /* */ @(test) */", 's := "@(test)"', "s := `\n@(test)\n`", "@(testing)", '@(link_name="test")', "@(private)"]) {
      expect([no, hasOdinTest(`${no}\nx :: proc() {}`)]).toEqual([no, false]);
    }
  });

  test("packages with a test are found, each once", () => {
    const files = {
      "main.odin": `package main\n${TEST}`,
      "math/a.odin": `package math\n${TEST}`,
      "math/b_test.odin": `package math\n${TEST}`,
      "plain/x.odin": "package plain\n",
      "notes/x.txt": TEST,
    };
    expect(odinTestPackages(project(files), Object.keys(files))).toEqual(["./", "./math"]);
  });

  test("named files and folders become their packages", () => {
    expect(odinPackagesOf(["math/a.odin", "./math", "math/", "main.odin", ".", "./"])).toEqual(["./math", "./"]);
  });

  test("the nearest ols.json gives the collections that exist and the defines", () => {
    const rootDir = project({
      "ols.json": JSON.stringify({
        collections: [
          { name: "core", path: "lib" },
          { name: "proj", path: "lib" },
          { name: "gone", path: "C:\\Odin\\shared" },
        ],
        checker_args: "-vet -define:LIMIT=7 -define:ODIN_TEST_THREADS=9",
      }),
      "lib/x.odin": "package lib\n",
      "math/a.odin": TEST,
      "game/ols.json": JSON.stringify({ collections: [{ name: "game", path: "src" }] }),
      "game/src/a.odin": TEST,
      "broken/ols.json": "{ nope",
      "broken/a.odin": TEST,
    });
    const packages = ["./math", "./game/src", "./broken"];
    const runs = odinCommand({ rootDir, packages, filter: "it's", threads: 0.5 })[2]!.match(/^run .*$/gm);
    const own = `'-define:ODIN_TEST_THREADS=1' '-define:ODIN_TEST_FANCY=false' '-define:ODIN_TEST_NAMES=it'\\''s'`;
    expect(runs).toEqual([
      `run './math' '-collection:proj=lib' '-define:LIMIT=7' ${own}`,
      `run './game/src' '-collection:game=game/src' ${own}`,
      `run './broken' ${own}`,
    ]);
  });

  test("counts are summed over a shard's packages", () => {
    const out = [
      "Finished 3 tests in 1.2ms. All tests were successful.",
      "Finished 1 test in 90.1µs. The test was successful.",
      "Finished 4 tests in 1m2.5s. 1 test failed.",
      " - a.b  \texpected 3, got 4",
      "Finished 2 tests in 3ms. All tests failed.",
      "Finished 2 tests in 3ms. 1 test was left undone. 1 test failed.",
      "Finished 99 tests, says a test itself",
      "No tests to run.",
    ].join("\n");
    expect(odinCounts(out, 1)).toEqual({ passed: 8, failed: 4, skipped: 0 });
    expect(odinCounts("Error: does not build", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(odinCounts("No tests to run.", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
  });

  // A stand-in `odin`: it answers by package, and leaves its program where `-out:` says.
  const FAKE = `#!/bin/sh
pkg="$2"
for a in "$@"; do case "$a" in -out:*) out="\${a#-out:}";; *NAMES=nothing) none=1;; esac; done
[ -e "$out" ] && { echo "$out is taken" >&2; exit 9; }
echo "$pkg" >> "$LOG"
[ -n "$none" ] && { echo "No tests to run."; exit 0; }
case "$pkg" in
  *windows*) echo "Cannot test package; no procedures with @(test) attribute found." >&2; exit 1;;
  *x86*) echo "Syntax Error: Directory contains no .odin files for the specified platform: /p/x86" >&2; exit 1;;
  *imports*) echo "/p/a.odin(3:1) Syntax Error: Directory contains no .odin files for the specified platform: ../x86" >&2; exit 1;;
  *bad*) echo "Finished 2 tests in 1ms. 1 test failed." >&2; exit 1;;
  *broken*) echo "Syntax Error" >&2; exit 1;;
esac
echo "Finished 2 tests in 1ms. All tests were successful." >&2
`;
  const start = (files: Record<string, string>) => {
    const bin = project({ odin: FAKE });
    Fs.chmodSync(Path.join(bin, "odin"), 0o755);
    const log = Path.join(bin, "log");
    const before = { PATH: process.env.PATH, LOG: process.env.LOG };
    process.env.PATH = `${bin}:${before.PATH}`;
    process.env.LOG = log;
    cleanups.push(() => {
      process.env.PATH = before.PATH;
      if (before.LOG === undefined) delete process.env.LOG;
      else process.env.LOG = before.LOG;
    });
    const web = makeWebHandler({ passEnv: ["LOG"], dataDir: project({}), maxConcurrency: 4 });
    cleanups.push(() => web.dispose());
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
    const ran = () => Fs.readFileSync(log, "utf-8").trim().split("\n").sort();
    return { post, ran, upload: post("/v0/upload_test", { files }) };
  };

  test("every package runs once across shards", async () => {
    const { post, ran, upload } = start({
      "a/util/x.odin": TEST,
      "b/util/x.odin": TEST,
      "c/x.odin": TEST,
      "windows/x.odin": TEST,
      "x.odin": TEST,
    });
    const { workspaceId, detected } = await upload;
    expect(detected.kind).toBe("odin-test");
    expect(detected.testFiles).toEqual(["./", "./a/util", "./b/util", "./c", "./windows"]);
    const run = await post("/v0/run_test", { workspaceId, mode: "all", shards: 3 });
    expect(run).toMatchObject({ ok: true, passed: 8, failed: 0 });
    expect(run.shards).toHaveLength(3);
    expect(ran()).toEqual(detected.testFiles);
  });

  test("a failing package does not hide the ones after it, and a broken build fails", async () => {
    const { post, ran, upload } = start({ "a_bad/x.odin": TEST, "b/x.odin": TEST, "broken/x.odin": TEST, "imports/x.odin": TEST });
    const { workspaceId } = await upload;
    const run = await post("/v0/run_test", { workspaceId, mode: "files", files: ["a_bad", "b"], shards: 1 });
    expect(run).toMatchObject({ ok: false, passed: 3, failed: 1 });
    expect(ran()).toEqual(["./a_bad", "./b"]);
    for (const pkg of ["broken", "imports"]) {
      const broken = await post("/v0/run_test", { workspaceId, mode: "files", files: [pkg] });
      expect(broken).toMatchObject({ ok: false, passed: 0, failed: 1 });
    }
  });

  test("two files of one package run it once", async () => {
    const { post, ran, upload } = start({ "a/x.odin": TEST, "a/y.odin": TEST });
    const { workspaceId } = await upload;
    const run = await post("/v0/run_test", { workspaceId, mode: "files", files: ["a/x.odin", "a/y.odin"], shards: 2 });
    expect(run).toMatchObject({ ok: true, passed: 2 });
    expect(ran()).toEqual(["./a"]);
  });

  test("a run in which no test ran is not green", async () => {
    const { post, upload } = start({ "a/x.odin": TEST, "windows/x.odin": TEST, "x86/x.odin": TEST });
    const { workspaceId } = await upload;
    expect(await post("/v0/run_test", { workspaceId, mode: "all", filter: "nothing" })).toMatchObject({ ok: false, passed: 0, failed: 0 });
    expect(await post("/v0/run_test", { workspaceId, mode: "files", files: ["windows", "x86"] })).toMatchObject({ ok: false, passed: 0, failed: 0 });
  });
});
