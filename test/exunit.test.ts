import { afterEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive, type RunnerDetectorService } from "../src/services/detector.ts";
import { makeWebHandler } from "../src/server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-exunit-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), content);
  }
  return dir;
};
const detector: RunnerDetectorService = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const detect = (files: Record<string, string>) => Effect.runSync(detector.detect(project(files)));
const parse = (output: string, exitCode: number) => {
  const { passed, failed, skipped } = detector.parseOutput("exunit", output, "", exitCode);
  return [passed, failed, skipped];
};

const mixfile = (module: string, config: string) =>
  `defmodule ${module}.MixProject do\n  use Mix.Project\n  def project, do: [version: "0.1.0", ${config}]\nend\n`;
const suite = (module: string, ...names: Array<string>) =>
  `defmodule ${module}Test do\n  use ExUnit.Case\n${names.map((n) => `  test "${n}", do: IO.puts("ran ${n}")\n`).join("")}end\n`;

describe("ExUnit detection", () => {
  test("finds a project's own tests, and no suites in its packages", () => {
    const found = detect({
      "mix.exs": mixfile("App", "app: :app"),
      "test/test_helper.exs": "",
      "test/support/factory.ex": "",
      "test/app/cart_test.exs": "",
      "other/stray_test.exs": "",
      "deps/nif/test/nif_test.exs": "",
      "deps/nif/CMakeLists.txt": "",
      "_build/test/lib/nif/x_test.exs": "",
    });
    expect(found.suites.map((s) => s.kind)).toEqual(["exunit"]);
    expect(found.testFiles).toEqual(["test/app/cart_test.exs"]);
    expect(found.supportsSharding).toBe(true);
  });

  test("follows test_paths, and an umbrella's apps", () => {
    expect(
      detect({
        "mix.exs": mixfile("App", 'app: :app, test_paths: ["lib", "integration"]'),
        "lib/a_test.exs": "",
        "integration/b_test.exs": "",
        "test/c_test.exs": "",
      }).testFiles,
    ).toEqual(["integration/b_test.exs", "lib/a_test.exs"]);

    const umbrella = (apps: string) =>
      detect({
        "mix.exs": mixfile("Umb", `apps_path: "${apps}"`),
        [`${apps}/one/mix.exs`]: mixfile("One", "app: :one"),
        [`${apps}/one/test/a_test.exs`]: "",
        [`${apps}/two/mix.exs`]: mixfile("Two", 'app: :two, test_paths: ["spec"]'),
        [`${apps}/two/spec/b_test.exs`]: "",
        "test/not_run_test.exs": "",
      });
    expect(umbrella("apps").testFiles).toEqual(["apps/one/test/a_test.exs", "apps/two/spec/b_test.exs"]);
    expect(umbrella("apps").supportsSharding).toBe(true);
    // Mix finds the app of a file only under `apps/`.
    expect(umbrella("packages").testFiles).toHaveLength(2);
    expect(umbrella("packages").supportsSharding).toBe(false);
  });

  test("each of several shards gets its own files and partition number", () => {
    const rootDir = project({ "mix.exs": mixfile("App", "app: :app") });
    const base = { rootDir, runner: "exunit" as const, files: ["test/a_test.exs"] };
    const second = detector.buildShardCommand({ ...base, shardIndex: 1, shardCount: 2 });
    expect(second.cmd.slice(3)).toEqual(["sh", "", "test/a_test.exs"]);
    expect(second.env.MIX_TEST_PARTITION).toBe("2");
    expect(detector.buildShardCommand({ ...base, shardIndex: 0, shardCount: 1 }).env.MIX_TEST_PARTITION).toBeUndefined();
  });
});

describe("ExUnit counts", () => {
  test("Elixir 1.20 and later", () => {
    const done = "Finished in 0.02 seconds (0.02s async, 0.00s sync)\n\n";
    expect(parse(`${done}Result: 7 passed (2 doctests, 1 property, 4 tests), 1 skipped, 1 excluded`, 0)).toEqual([7, 0, 2]);
    expect(parse(`${done}Result: 3/5 passed (2/2 doctests, 1/3 tests)\nFailed: 2 tests`, 2)).toEqual([3, 2, 0]);
    expect(parse(`${done}Result: 0 tests, 2 invalid`, 2)).toEqual([0, 2, 0]);
    expect(parse(`${done}Result: 0 tests`, 0)).toEqual([0, 0, 0]);
    expect(parse(`==> a\n${done}Result: 1 passed\n==> b\n${done}Result: 1/2 passed\nFailed: 1 test`, 2)).toEqual([2, 1, 0]);
  });

  test("Elixir before 1.20", () => {
    const done = "Finished in 0.2 seconds (0.2s async, 0.01s sync)\n";
    expect(parse(`${done}2 doctests, 1 property, 6 tests, 0 failures, 1 excluded, 1 skipped`, 0)).toEqual([7, 0, 2]);
    expect(parse(`${done}2 tests, 1 failure`, 2)).toEqual([1, 1, 0]);
    expect(parse(`${done}2 tests, 0 failures, 2 invalid`, 2)).toEqual([0, 2, 0]);
    expect(parse(`${done}0 failures`, 0)).toEqual([0, 0, 0]);
    expect(parse(`==> a\n${done}1 test, 0 failures\n==> b\n${done}3 tests, 1 failure`, 2)).toEqual([3, 1, 0]);
  });

  test("what tests print is not a summary, and no summary is a failure", () => {
    expect(parse("5 tests, 5 failures\nFinished in 0.1 seconds\n1 test, 0 failures", 0)).toEqual([1, 0, 0]);
    expect(parse("== Compilation error in file test/a_test.exs ==", 1)).toEqual([0, 1, 0]);
    expect(parse("log\n... [truncated 9 chars]", 0)).toEqual([1, 0, 0]);
  });

  test("a filter that matches nothing is not a failure, unless something else failed after it", () => {
    const none = 'The --name-pattern option was given to "mix test" but no test was executed';
    expect(matchedNoTests("exunit", `Result: 0 tests, 3 excluded\n${none}\n`, 1)).toBe(true);
    expect(matchedNoTests("exunit", `${none.replace("name-pattern", "only")}\n`, 1)).toBe(true);
    expect(matchedNoTests("exunit", `${none}\n==> b\n== Compilation error in file test/b_test.exs ==\n`, 1)).toBe(false);
    expect(matchedNoTests("exunit", `${none}\n`, 2)).toBe(false);
  });
});

/** Runs only where Elixir is installed. */
describe.skipIf(!Bun.which("mix"))("ExUnit with the real mix", () => {
  const start = () => {
    const web = makeWebHandler({ dataDir: project({}), maxConcurrency: 3, defaultTimeoutMs: 60_000 });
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
  const ran = (r: any): Array<string> =>
    r.shards.flatMap((s: any) => [...s.stdout.matchAll(/ran (\w+)/g)].map((m: RegExpMatchArray) => m[1])).sort();

  test("shards of one revision run every test once, and an edit is compiled", async () => {
    const post = start();
    const lib = (n: number) => `defmodule App do\n  @doc """\n      iex> App.v()\n      1\n  """\n  def v, do: ${n}\nend\n`;
    const { workspaceId } = await post("/v0/upload_test", {
      files: {
        "mix.exs": mixfile("App", "app: :app"),
        "lib/app.ex": lib(1),
        "test/test_helper.exs": "ExUnit.start()\n",
        "test/a_test.exs": suite("A", "one", "two"),
        "test/b_test.exs": suite("B", "three"),
        "test/doc_test.exs": "defmodule DocTest do\n  use ExUnit.Case\n  doctest App\nend\n",
      },
    });
    const run = (more = {}) => post("/v0/run_test", { workspaceId, ...more });
    const all = await run();
    expect([all.ok, all.passed, all.failed, all.shards.length]).toEqual([true, 4, 0, 3]);
    expect(ran(all)).toEqual(["one", "three", "two"]);

    const filtered = await run({ filter: "three" });
    expect([filtered.ok, filtered.passed]).toEqual([true, 1]);
    expect((await run({ filter: "nothing" })).ok).toBe(false);

    await post("/v0/modify_test", { workspaceId, files: { "lib/app.ex": lib(2) } });
    const edited = await run();
    expect([edited.ok, edited.passed, edited.failed]).toEqual([false, 3, 1]);

    await post("/v0/modify_test", { workspaceId, files: { "lib/app.ex": "defmodule App do" } });
    const broken = await run();
    expect([broken.ok, broken.passed]).toEqual([false, 0]);
    expect(broken.shards[0].stderr).toContain("the Elixir project does not compile");
  }, 120_000);

  test("an umbrella's tests run once, whatever its apps folder is called", async () => {
    for (const [apps, shards] of [["apps", 3], ["packages", 1]] as const) {
      const post = start();
      const app = (name: string, module: string, deps: string) => ({
        [`${apps}/${name}/mix.exs`]: mixfile(module, `app: :${name}, build_path: "../../_build", deps_path: "../../deps", lockfile: "../../mix.lock", deps: [${deps}]`),
        [`${apps}/${name}/test/test_helper.exs`]: "ExUnit.start()\n",
        [`${apps}/${name}/test/a_test.exs`]: suite(`${module}.A`, `${name}_a`),
        [`${apps}/${name}/test/b_test.exs`]: suite(`${module}.B`, `${name}_b`),
      });
      const { workspaceId } = await post("/v0/upload_test", {
        files: { "mix.exs": mixfile("Umb", `apps_path: "${apps}", deps: []`), ...app("one", "One", ""), ...app("two", "Two", "{:one, in_umbrella: true}") },
      });
      const r = await post("/v0/run_test", { workspaceId });
      expect([r.ok, r.passed, r.failed, r.shards.length]).toEqual([true, 4, 0, shards]);
      expect(ran(r)).toEqual(["one_a", "one_b", "two_a", "two_b"]);
    }
  }, 120_000);
});
