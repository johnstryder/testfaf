import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { mojoCommand, parseMojoOutput } from "../src/services/mojo.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-mojo-"));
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

const PIXI = '[workspace]\nname = "x"\n\n[dependencies]\nmojo = "==1.3.0"\n';
const suite = (...tests: Array<string>) =>
  `from std.testing import TestSuite\n${tests.map((t) => `def ${t}() raises:\n    pass\n`).join("")}def main() raises:\n    TestSuite.discover_tests[__functions_in_module()]().run()\n`;
const PY_TEST = "def test_ok(): assert True\n";

/**
 * Behaves like `mojo run` 1.3.0: tests whose name contains "bad" fail, a pass is reported on
 * stdout and a failure on stderr. Fails every test when MODULAR_HOME is not set. Appends each file it runs to `log`.
 */
const fakeMojo = (log: string) => `#!/usr/bin/env bash
shift
while [ "$1" = -I ]; do shift 2; done
file=$1; flag=$2; shift; shift
only=" $* "
[ "$flag" = --skip-all ] || echo "$file" >> '${log}'
p=0; f=0; s=0; body=
for t in $(sed -n 's/^def \\(test_[a-z_]*\\)().*/\\1/p' "$file"); do
  if [ "$flag" = --skip-all ] || { [ "$flag" = --only ] && [[ "$only" != *" $t "* ]]; }; then r=skip; s=$((s+1))
  elif [[ $t == *bad* ]] || [ ! -e "$MODULAR_HOME/std" ]; then r=fail; f=$((f+1))
  else r=pass; p=$((p+1)); fi
  body+="    $r [ 0.001 ] $t"$'\\n'
done
report="Running $((p+f+s)) tests for $file"$'\\n'"$body--------"$'\\n'"Summary [ 0.001 ] $((p+f+s)) tests run: $p passed , $f failed , $s skipped "
if [ $f = 0 ]; then echo "$report"; else echo "$report" >&2; exit 1; fi
`;

describe("mojo", () => {
  test("detects a pixi project's test files, without helpers or packages in .pixi", async () => {
    const res = await detect({
      "pixi.toml": PIXI,
      "src/geo.mojo": "def area() -> Int:\n    return 1\n",
      "test/test_area.mojo": suite("test_a"),
      "test/shape_test.mojo": suite("test_b"),
      "test/test_utils.mojo": "def helper():\n    pass\n",
      "test/test_no_main.mojo": "def test_forgotten() raises:\n    pass\n",
      ".pixi/envs/default/lib/python3.12/site-packages/pkg/test_x.py": PY_TEST,
    });
    expect(res.suites.map((s) => s.kind)).toEqual(["mojo"]);
    expect(res.testFiles).toEqual(["test/shape_test.mojo", "test/test_area.mojo", "test/test_no_main.mojo"]);
    expect(res.supportsSharding).toBe(true);
  });

  test("a uv project with only Mojo tests is a Mojo project", async () => {
    const res = await detect({
      "pyproject.toml": '[project]\nname = "x"\ndependencies = ["mojo>=1.0"]\n',
      "test/test_area.mojo": suite("test_a"),
    });
    expect(res.kind).toBe("mojo");
  });

  test("pytest stays first in a repo with Python tests, and Mojo tests are a second suite", async () => {
    for (const extra of [{}, { "pyproject.toml": "[project]\nname = 'x'\n" }]) {
      const res = await detect({
        ...extra,
        "pixi.toml": PIXI,
        "tests/test_api.py": PY_TEST,
        "tests/test_kernel.mojo": suite("test_a"),
        "tests/test_other.mojo": suite("test_b"),
      });
      expect(res.suites.map((s) => s.kind)).toEqual(["pytest", "mojo"]);
      expect(res.testFiles).toEqual(["tests/test_api.py"]);
    }
  });

  test("finds the dependency however a manifest writes it", async () => {
    for (const files of [
      { "pixi.toml": '[package.host-dependencies]\nmojo-compiler = "=1.2.0"\n' },
      { "pixi.toml": '[dependencies]\nmax = { version = "*" }\n' },
      { "mojoproject.toml": "[project]\n" },
    ]) {
      expect((await detect(files as Record<string, string>)).kind).toBe("mojo");
    }
    expect((await detect({ "pixi.toml": "[tool.x]\nmax = 5\n" })).kind).toBe("bun");
  });

  test("a pixi project without Mojo is not one", async () => {
    const res = await detect({ "pixi.toml": '[dependencies]\npython = "*"\n', "tests/test_api.py": PY_TEST });
    expect(res.suites.map((s) => s.kind)).toEqual(["pytest"]);
  });

  test("imports from the folders the project's tasks name, the top folder and src", () => {
    const rootDir = project({
      "pixi.toml": `${PIXI}[tasks]\ntest = "mojo run -I lib/ -I ../outside -I $HOME/x -I gone test/test_a.mojo"\n`,
      "lib/a.mojo": "",
      "src/b.mojo": "",
    });
    const script = mojoCommand({ rootDir, files: ["test/test_a.mojo"], filter: undefined })[2]!;
    expect(script).toContain(`'mojo' run -I 'lib' -I '.' -I 'src' "$file" </dev/null`);
  });

  test("counts add up over files, and a file without a report is one test", () => {
    const stdout = [
      "",
      "[testfaf] mojo run test/test_pass.mojo",
      "Summary [ 0.1 ] 9 tests run: 9 passed , 0 failed , 0 skipped",
      "9 passed, 3 failed",
      "",
      "Running 2 tests for /w/test/test_pass.mojo ",
      "    pass [ 0.001 ] test_a",
      "    skip [ 0.009 ] test_b",
      "--------",
      "Summary [ 0.009 ] 2 tests run: 1 passed , 0 failed , 1 skipped ",
      "",
      "[testfaf] mojo run test/test_fail.mojo",
      "",
      "[testfaf] mojo run test/test_broken.mojo",
      "",
      "[testfaf] mojo run test/test_plain.mojo",
    ].join("\n");
    const stderr = [
      "",
      "[testfaf] mojo run test/test_pass.mojo",
      "",
      "[testfaf] mojo run test/test_fail.mojo",
      "Unhandled exception caught during execution: ",
      "Running 3 tests for /w/test/test_fail.mojo ",
      "Summary [ 0.034 ] 3 tests run: 1 passed , 2 failed , 0 skipped ",
      "Test suite' /w/test/test_fail.mojo 'failed! ",
      "[testfaf] exit 1",
      "",
      "[testfaf] mojo run test/test_broken.mojo",
      "error: failed to parse the provided Mojo source module",
      "[testfaf] exit 1",
      "",
      "[testfaf] mojo run test/test_plain.mojo",
    ].join("\n");
    expect(parseMojoOutput(stdout, stderr, 1)).toEqual({ passed: 3, failed: 3, skipped: 1 });
    expect(parseMojoOutput("", "[testfaf] mojo not found", 127)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  describe("through the API", () => {
    const start = (files: Record<string, string>) => {
      const data = project({});
      const log = Path.join(data, "ran.log");
      const web = makeWebHandler({ dataDir: Path.join(data, "data"), maxConcurrency: 4 });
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
      const sourceDir = project({ "pixi.toml": PIXI, ...files, ".pixi/envs/default/bin/mojo": fakeMojo(log), ".pixi/envs/default/share/max/std": "" });
      return {
        upload: () => post("/v0/upload_test", { sourceDir }),
        run: (body: object) => post("/v0/run_test", body),
        ran: () => Fs.readFileSync(log, "utf-8").trim().split("\n").sort(),
      };
    };

    test("every file runs once across shards, and the shards add up", async () => {
      const names = ["a", "b", "c", "d", "e"].map((n) => `test/test_${n}.mojo`);
      const api = start({
        ...Object.fromEntries(names.map((f) => [f, suite("test_one", "test_two")])),
        "test/test_b.mojo": suite("test_one", "test_bad"),
      });
      const { workspaceId } = await api.upload();
      const res = await api.run({ workspaceId, shards: 3 });
      expect(res).toMatchObject({ runner: "mojo", ok: false, passed: 9, failed: 1, skipped: 0 });
      expect(res.shards).toHaveLength(3);
      expect(api.ran()).toEqual(names);
    });

    test("a filter runs only the files with a matching test", async () => {
      const api = start({
        "test/test_a.mojo": suite("test_area", "test_bad"),
        "test/test_b.mojo": suite("test_other"),
      });
      const { workspaceId } = await api.upload();
      const hit = await api.run({ workspaceId, shards: 2, filter: "area" });
      expect(hit).toMatchObject({ ok: true, passed: 1, failed: 0 });
      expect(api.ran()).toEqual(["test/test_a.mojo"]);
      const miss = await api.run({ workspaceId, shards: 2, filter: "nothing" });
      expect(miss).toMatchObject({ ok: false, passed: 0, failed: 0 });
      expect(miss.message).toContain("no test matches");
      const invalid = await api.run({ workspaceId, shards: 2, filter: "(" });
      expect(invalid).toMatchObject({ ok: false, passed: 0, failed: 2 });
    });

    test("files without tests are not green", async () => {
      const api = start({ "test/test_none.mojo": suite() });
      const { workspaceId } = await api.upload();
      expect(await api.run({ workspaceId })).toMatchObject({ ok: false, passed: 0, failed: 0 });
    });
  });
});
