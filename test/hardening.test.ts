/** Bad file names, filters and numbers in a request, what the graph may read, and what a parser may believe. */
import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { defaultTestfafConfig } from "../src/config.ts";
import type { RunnerKind } from "../src/schema.ts";
import { makeCoreServicesLayer, makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { collectShardClosure, DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";
import { TestOrchestrator } from "../src/services/orchestrator.ts";

const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-hardening-"));
const web = makeWebHandler({ dataDir: Path.join(scratch, "data"), maxConcurrency: 2 });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(scratch, { recursive: true, force: true });
});

let made = 0;
const project = (files: Record<string, string>): string => {
  const root = Path.join(scratch, `p${made++}`);
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(root, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(root, rel), text);
  }
  return root;
};

const post = async (path: string, body: unknown) => {
  const res = await web.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
};

const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const command = (runner: RunnerKind, files: Array<string>, filter?: string, rootDir = "/x") =>
  detector.buildShardCommand({ rootDir, runner, files, shardIndex: 0, shardCount: 1, ...(filter ? { filter } : {}) }).cmd;

const TWO_TESTS = `import { expect, test } from "bun:test";\ntest("-1 is negative", () => expect(-1).toBeLessThan(0));\ntest("other", () => {});\n`;
const uploaded = post("/v0/upload_test", { runner: "bun", files: { "package.json": "{}", "a.test.ts": TWO_TESTS } }).then(
  (r) => r.json.workspaceId as string,
);

const BAD_FILES = ["--preload=./evil.ts", "-t", "/etc/passwd", "../outside.test.ts", "a/../../outside.test.ts", "..\\outside.test.ts", "a\0.test.ts", ""];
const BAD_NUMBERS = [0, -1, 1.5, "NaN"];

describe("requests", () => {
  test.each(BAD_FILES)("run_test refuses the file %j", async (file) => {
    expect((await post("/v0/run_test", { workspaceId: await uploaded, mode: "files", files: [file] })).status).toBe(400);
  });

  test("run_test refuses bad numbers and a NUL in the filter", async () => {
    const workspaceId = await uploaded;
    for (const n of BAD_NUMBERS) {
      for (const field of ["shards", "timeoutMs"]) {
        expect([field, n, (await post("/v0/run_test", { workspaceId, [field]: n })).status]).toEqual([field, n, 400]);
      }
    }
    expect((await post("/v0/run_test", { workspaceId, timeoutMs: 2 ** 31 })).status).toBe(400);
    expect((await post("/v0/run_test", { workspaceId, filter: "a\0b" })).status).toBe(400);
  });

  test("mutate_diff refuses bad numbers", async () => {
    const { json: up } = await post("/v0/upload_test", {
      runner: "bun",
      files: { "package.json": "{}", "a.ts": "export const a = 1;\n", "a.test.ts": `import { expect, test } from "bun:test";\nimport { a } from "./a";\ntest("a", () => expect(a).toBeGreaterThan(0));\n` },
    });
    const { workspaceId } = up;
    await post("/v0/modify_test", { workspaceId, files: { "a.ts": "export const a = 2;\n" } });
    expect((await post("/v0/mutate_diff", { workspaceId, maxMutants: 1, concurrency: 1, timeoutMs: 30_000 })).status).toBe(200);
    for (const n of BAD_NUMBERS) {
      for (const field of ["maxMutants", "concurrency", "timeoutMs"]) {
        expect([field, n, (await post("/v0/mutate_diff", { workspaceId, [field]: n })).status]).toEqual([field, n, 400]);
      }
    }
  });

  test("the run_test tool gives an error for a bad file and a bad number", async () => {
    const workspaceId = await uploaded;
    for (const extra of [{ mode: "files", files: ["--preload=./evil.ts"] }, { shards: -1 }]) {
      const { json } = await post("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "run_test", arguments: { workspaceId, ...extra } },
      });
      expect(Boolean(json.error ?? json.result?.isError)).toBe(true);
    }
  });

  test("a caller that skips the API is refused too, and a refused diff leaves no revision", async () => {
    const layer = makeCoreServicesLayer({ ...defaultTestfafConfig(), dataDir: Path.join(scratch, "direct") });
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const orchestrator = yield* TestOrchestrator;
        const { workspaceId, revisionId } = yield* orchestrator.uploadTest({
          runner: "bun",
          files: { "package.json": "{}", "a.test.ts": TWO_TESTS },
        });
        const option = yield* Effect.exit(orchestrator.runTest({ workspaceId, mode: "files", files: ["--preload=./evil.ts"] }));
        const shards = yield* Effect.exit(orchestrator.runTest({ workspaceId, shards: Number.NaN }));
        const diff = yield* Effect.exit(
          orchestrator.sendCodeDiff({ workspaceId, diff: "--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+1;\n", shards: Number.NaN }),
        );
        const after = yield* orchestrator.runTest({ workspaceId });
        return [option._tag, shards._tag, diff._tag, after.revisionId === revisionId];
      }).pipe(Effect.provide(layer), Effect.scoped) as Effect.Effect<Array<unknown>, unknown>,
    );
    expect(outcome).toEqual(["Failure", "Failure", "Failure", true]);
  });

  test("ordinary names and filters still work", async () => {
    const workspaceId = await uploaded;
    for (const file of ["a.test.ts", "./a.test.ts"]) {
      const { json } = await post("/v0/run_test", { workspaceId, mode: "files", files: [file], shards: 1, timeoutMs: 60_000 });
      expect([json.ok, json.passed]).toEqual([true, 2]);
    }
    const { json } = await post("/v0/run_test", { workspaceId, filter: "-1 is negative", shards: 1 });
    expect([json.ok, json.passed]).toEqual([true, 1]);
  });
});

describe("runner commands", () => {
  // Read as an option of its own, each of these would load code or change what runs.
  test.each([
    ["vitest", "--testNamePattern=--config=x"],
    ["jest", "--testNamePattern=--config=x"],
    ["rstest", "--testNamePattern=--config=x"],
    ["pytest", "-k=--config=x"],
    ["gradle", "--tests=--config=x"],
    ["dotnet-test", "--filter=--config=x"],
    ["moonbit", "--filter=--config=x"],
    ["swift-test", "--filter=--config=x"],
    ["blood-test", "-k=--config=x"],
    ["pest", "--filter=--config=x"],
    ["playwright", "--grep=--config=x"],
  ] as Array<[RunnerKind, string]>)("%s keeps a filter like an option as a value", (runner, joined) => {
    const cmd = command(runner, ["a"], "--config=x");
    expect(cmd).toContain(joined);
    expect(cmd).not.toContain("--config=x");
  });

  test.each(["cargo-test", "cargo-nextest"] as Array<RunnerKind>)("%s gets such a filter after its options", (runner) => {
    expect(command(runner, [], "--config=x").slice(-3)).toEqual(["--", "--", "--config=x"]);
    expect(command(runner, [], "adds").at(-1)).toBe("adds");
  });

  test("a plain filter is passed as before", () => {
    expect(command("vitest", ["a.test.ts"], "adds").join(" ")).toContain("-t adds");
    expect(command("pytest", ["test_a.py"], "adds").join(" ")).toContain("-k adds");
  });

  test("a test file found with a name like an option is passed as a path", () => {
    expect(command("bun", ["-a.test.ts"])).toContain("./-a.test.ts");
    expect(command("pytest", ["@opts/test_a.py"])).toContain("./@opts/test_a.py");
    expect(command("roc-test", ["./--help"]).at(-1)).toBe("./--help");
    expect(command("bun", ["a.test.ts"])).toContain("a.test.ts");
  });

  test("pest gets such a filter as a value when it runs once per file", () => {
    const root = project({ "composer.json": "{}", "vendor/composer/installed.json": `{"packages":[{"name":"pestphp/pest","version":"v1.23.1"}]}`, "vendor/bin/pest": `#!/bin/sh\nprintf '%s\\n' "$@"\n` });
    Fs.chmodSync(Path.join(root, "vendor/bin/pest"), 0o755);
    const [bin, ...args] = command("pest", ["a.php", "b.php"], "--config=x", root);
    const run = Bun.spawnSync([bin!, ...args], { cwd: root });
    expect(run.stdout.toString().trim().split("\n")).toEqual(["a.php", "--filter=--config=x", "b.php", "--filter=--config=x"]);
  });

  test("phpunit gets such a filter as a value", () => {
    const [, , script, , ...args] = command("phpunit", ["a.php"], "--config=x");
    expect(script).toContain('"--filter=$filter"');
    expect(script).not.toContain("--filter \"");
    expect(args[1]).toBe("--config=x");
  });

  test("vitest runs the test that such a filter names", () => {
    const root = project({
      "package.json": "{}",
      "a.test.ts": `import { test } from "vitest";\ntest("-1 is negative", () => {});\ntest("other", () => {});\n`,
    });
    Fs.symlinkSync(Path.join(import.meta.dir, "../node_modules"), Path.join(root, "node_modules"));
    const { cmd, env } = detector.buildShardCommand({ rootDir: root, runner: "vitest", files: ["a.test.ts"], filter: "-1 is negative", shardIndex: 0, shardCount: 1 });
    const run = Bun.spawnSync([...cmd], { cwd: root, env: { ...process.env, ...env } });
    expect(detector.parseOutput("vitest", run.stdout.toString(), run.stderr.toString(), run.exitCode)).toMatchObject({ passed: 1, failed: 0 });
  });
});

describe("graph", () => {
  test("a shard's files never lead outside the workspace", () => {
    const root = project({
      "w/a.test.ts": `import "./link";\nimport "../secret";\nimport "./b";\n`,
      "w/b.ts": "export {};\n",
      "secret.ts": "export const key = 1;\n",
    });
    const w = Path.join(root, "w");
    Fs.symlinkSync("../secret.ts", Path.join(w, "link.ts"));
    Fs.symlinkSync("b.ts", Path.join(w, "inner.ts"));
    expect(collectShardClosure(w, ["a.test.ts", "../secret.ts", "link.ts", "inner.ts"]).sort()).toEqual(["a.test.ts", "b.ts", "inner.ts"]);
  });

  test("files in a revision's linked build folder count as inside, links out of it do not", () => {
    const root = project({
      "first/build/gen.ts": "export {};\n",
      "w/a.test.ts": `import "./build/gen";\nimport "./build/out";\n`,
      "secret.ts": "export const key = 1;\n",
    });
    Fs.symlinkSync("../../secret.ts", Path.join(root, "first/build/out.ts"));
    Fs.symlinkSync(Path.join(root, "first/build"), Path.join(root, "w/build"));
    expect(collectShardClosure(Path.join(root, "w"), ["a.test.ts"]).sort()).toEqual(["a.test.ts", "build/gen.ts"]);
  });

  test.each(["yarn.lock", "tsconfig.base.json"])("a change to %s runs every test, though one imports it", (changed) => {
    const root = project({
      "package.json": "{}",
      [changed]: "{}",
      "a.test.ts": `import "./${changed}";\n`,
      "b.test.ts": "export {};\n",
    });
    const picked = Effect.runSync(
      DependencyGraph.pipe(
        Effect.flatMap((g) => g.selectAffectedTests({ rootDir: root, runner: "jest", allTests: ["a.test.ts", "b.test.ts"], changedFiles: [changed] })),
        Effect.provide(DependencyGraphLive),
      ),
    ) as any;
    expect(picked.selected ?? picked).toEqual(["a.test.ts", "b.test.ts"]);
  });
});

describe("parsers", () => {
  const counts = (runner: RunnerKind, stdout: string, exitCode: number, stderr = "") => {
    const { passed, failed, skipped } = detector.parseOutput(runner, stdout, stderr, exitCode);
    return { passed, failed, skipped };
  };

  test("a long indented log does not hold up the server", () => {
    const log = '      "key": "value",\n'.repeat(50_000);
    const startedAt = performance.now();
    expect(counts("bun", log, 0, `${log}\n 3 pass\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n`)).toEqual({ passed: 3, failed: 0, skipped: 0 });
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  test("text that a test prints is not the result", () => {
    // Every test was skipped: believing the log would make this shard look as if tests ran.
    expect(counts("pytest", "log: 7 passed\nsss   [100%]\n3 skipped in 0.01s\n", 0)).toEqual({ passed: 0, failed: 0, skipped: 3 });
    expect(counts("bun", "server: 7 pass 2 fail\n", 0, "\n 0 pass\n 3 skip\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n")).toEqual({ passed: 0, failed: 0, skipped: 3 });
    expect(counts("ctest", "100% tests passed out of 9\n67% tests passed, 1 tests failed out of 3\n", 8)).toEqual({ passed: 2, failed: 1, skipped: 0 });
    expect(counts("rspec", "9 examples, 0 failures\n3 examples, 1 failure\n", 1)).toEqual({ passed: 2, failed: 1, skipped: 0 });
  });

  test("a runner that exits with an error has a failure", () => {
    expect(counts("ctest", "100% tests passed, 0 tests failed out of 3\n", 8).failed).toBe(1);
    expect(counts("ctest", "100% tests passed out of 3\n", 8).failed).toBe(1);
    expect(counts("bun", "", 1, "\n 3 pass\n 0 fail\n 1 error\nRan 3 tests across 1 file. [5.00ms]\n").failed).toBe(1);
    expect(counts("rspec", "3 examples, 0 failures, 1 error occurred outside of examples\n", 1).failed).toBe(1);
    expect(counts("cargo-nextest", "Summary [ 0.1s] 3 tests run: 3 passed, 0 failed\n", 100).failed).toBe(1);
  });

  test("usual summaries read as before", () => {
    expect(counts("pytest", "==== 1 failed, 2 passed, 1 skipped, 3 warnings in 0.12s ====\n", 1)).toEqual({ passed: 2, failed: 1, skipped: 1 });
    expect(counts("pytest", "2 passed in 75.31s (0:01:15)\n", 0)).toEqual({ passed: 2, failed: 0, skipped: 0 });
    expect(counts("bun", "", 0, "\n 2 pass\n 0 fail\n 4 expect() calls\nRan 2 tests across 1 file. [9.00ms]\n")).toEqual({ passed: 2, failed: 0, skipped: 0 });
    expect(counts("ctest", "100% tests passed, 0 tests failed out of 3\n", 0)).toEqual({ passed: 3, failed: 0, skipped: 0 });
  });

  test("a .venv that is a file does not stop the run", () => {
    const root = project({ ".venv": "/somewhere/else\n", "test_a.py": "" });
    expect(() => command("pytest", ["test_a.py"], undefined, root)).not.toThrow();
  });
});
