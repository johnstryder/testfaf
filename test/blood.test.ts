import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { makeWebHandler } from "../src/server.ts";
import { bloodCommand, bloodMatchedNothing, parseBlood } from "../src/services/blood.ts";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { cloneDirFast } from "../src/services/snapshot-store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-blood-"));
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

const PACKAGE = 'Package {\n    name: "demo"\n}\n';
const MAIN = 'namespace demo\n\npub fn two() -> u64 { 2 }\n\ntest "gives two" { assert demo.two() == 2 }\n';

// What Blood 0.0.19 prints, on stderr unless every test passed.
const NO_MATCH = `query-v2 test scope=workspace
refused zzz: no matching tests
listed=0 picked=0 executed=0 passed=0 failed=0 skipped=0 refused=1`;
const BROKEN_TEST = `query-v2 test scope=workspace
demo.math.bad (depth 0, Direct) native
  fail cases=1: blood failure: assert failed in demo:demo.math.bad#e6e068a0f917 (math/ops.blood:6)
3 != 4
refused demo.other: [check] rejected untyped_literal: the literal has no type from its slot
listed=0 picked=4 executed=3 passed=2 failed=1 skipped=0 refused=1`;
const SYNTAX_ERROR = `query-v2 test scope=workspace
refused request: [load] rejected syntax_error: expected an unescaped identifier (broken.blood) at broken.blood:1:12

listed=0 picked=0 executed=0 passed=0 failed=0 skipped=0 refused=1`;

describe("blood", () => {
  test("finds the files with tests of a package or a workspace", async () => {
    const files = {
      "main.blood": MAIN,
      "math/ops.blood": "namespace demo.math\n\npub fn one() -> u64 { 1 }\n",
      "math/ops_tests.blood": 'namespace demo.math\n\n@skip("later") test "one" (seed: u64) { assert demo.math.one() == 1 }\n',
      "notes.blood": 'namespace demo\n\n// test "not one" { }\n',
      ".blood/store-main/old.blood": MAIN,
    };
    for (const manifest of [{ "package.blood": PACKAGE }, { "workspace.blood": "Workspace { members: [] }\n" }]) {
      const res = await detect({ ...files, ...manifest } as Record<string, string>);
      expect(res).toMatchObject({ kind: "blood-test", supportsSharding: false, commandPreview: "blood test" });
      expect(res.testFiles).toEqual(["main.blood", "math/ops_tests.blood"]);
    }
    // Without a manifest in the top folder, `blood test` has no project to run.
    expect((await detect({ ...files, "sub/package.blood": PACKAGE })).suites.map((s) => s.kind)).not.toContain("blood-test");
  });

  test("names files only when the caller picked them", () => {
    const command = (allFiles: boolean, filter?: string) => bloodCommand({ files: ["main.blood"], allFiles, filter });
    const base = ["blood", "--db", ".testfaf/blood", "test"];
    expect(command(true)).toEqual(base);
    expect(command(true, "two")).toEqual([...base, "-k", "two"]);
    expect(command(false)).toEqual([...base, "./main.blood"]);
  });

  test("a test that does not compile counts as failed", () => {
    expect(parseBlood(BROKEN_TEST, 1)).toEqual({ passed: 2, failed: 2, skipped: 0 });
    expect(parseBlood(SYNTAX_ERROR, 2)).toEqual({ passed: 0, failed: 1, skipped: 0 });
    const cached = "ok listed=0 picked=4 executed=0 passed=4 failed=0 skipped=1 refused=0 cached=4";
    expect(parseBlood(cached, 0)).toEqual({ passed: 4, failed: 0, skipped: 1 });
    // Killed before it could print a summary.
    expect(parseBlood("query-v2 test scope=workspace", 137)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  test("finding no test is not a failure, unlike code that does not compile", () => {
    expect(matchedNoTests("blood-test", NO_MATCH, 2)).toBe(true);
    expect(matchedNoTests("blood-test", SYNTAX_ERROR, 2)).toBe(false);
    expect(bloodMatchedNothing(`refused x: no matching tests\n${BROKEN_TEST}`)).toBe(false);
  });

  test("a revision leaves Blood's build folder behind", () => {
    const src = project({ "package.blood": PACKAGE, ".blood/store-main/x": "x", "data/.blood/x": "x" });
    const dst = Path.join(project({}), "rev");
    cloneDirFast(src, dst);
    expect(Fs.existsSync(Path.join(dst, ".blood"))).toBe(false);
    expect(Fs.existsSync(Path.join(dst, "data/.blood/x"))).toBe(true);
  });

  // The fake answers as Blood 0.0.19 does; the real one runs too where it is installed.
  for (const real of [false, true]) {
    test.skipIf(real && !Bun.which("blood"))(`runs once and reports edits, with ${real ? "the real" : "a fake"} blood`, async () => {
      const bin = project({
        ...(real ? {} : {
          blood: `#!/bin/sh
[ "$BLOOD_NO_VERDICT_CACHE" = 1 ] || exit 9
if [ "$4" = -k ] && [ "$5" = zzz ]; then echo '${NO_MATCH}' >&2; exit 2; fi
if grep -q 'broken(' main.blood; then echo '${SYNTAX_ERROR}' >&2; exit 2; fi
if grep -q '== 3' main.blood; then echo "listed=0 picked=1 executed=1 passed=0 failed=1 skipped=0 refused=0" >&2; exit 1; fi
echo "ok listed=0 picked=1 executed=1 passed=1 failed=0 skipped=0 refused=0"
`,
        }),
      });
      const { PATH, BLOOD_DEV_BACKEND } = process.env;
      cleanups.push(() => {
        process.env.PATH = PATH;
        if (BLOOD_DEV_BACKEND === undefined) delete process.env.BLOOD_DEV_BACKEND;
      });
      process.env.PATH = `${bin}:${PATH}`;
      // Blood 0.0.19 cannot link with GNU ld otherwise (anomalyco/blood#59).
      if (process.arch === "x64" && process.platform === "linux") process.env.BLOOD_DEV_BACKEND ??= "x64";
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

      const { workspaceId } = await post("/v0/upload_test", { files: { "package.blood": PACKAGE, "main.blood": MAIN } });
      const run = (extra = {}) => post("/v0/run_test", { workspaceId, shards: 3, ...extra });
      const green = await run();
      expect(green).toMatchObject({ runner: "blood-test", ok: true, passed: 1, failed: 0, skipped: 0 });
      expect(green.shards).toHaveLength(1);
      expect((await run()).shards[0].cached).toBe(true);
      expect(await run({ filter: "zzz" })).toMatchObject({ passed: 0, failed: 0 });

      await post("/v0/modify_test", { workspaceId, files: { "main.blood": MAIN.replace("== 2", "== 3") } });
      expect(await run()).toMatchObject({ ok: false, passed: 0, failed: 1 });
      await post("/v0/modify_test", { workspaceId, files: { "main.blood": `${MAIN}fn broken( {\n` } });
      expect(await run()).toMatchObject({ ok: false, passed: 0, failed: 1 });
    }, 30_000);
  }
});
