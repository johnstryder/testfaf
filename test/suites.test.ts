import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import type { DetectedRunner, DetectedSuite, RunnerKind } from "../src/schema.ts";
import { suitesToRun } from "../src/services/orchestrator.ts";
import { makeWebHandler } from "../src/server.ts";

const suite = (kind: RunnerKind, testFiles: Array<string>): DetectedSuite => ({
  kind,
  confidence: 0.9,
  reason: "",
  commandPreview: "",
  supportsSharding: true,
  testFiles,
});
const detected = (suites: Array<DetectedSuite>, chosen = false): DetectedRunner => ({
  ...suites[0]!,
  suites,
  ...(chosen ? { chosen: true } : {}),
});
const kinds = (picked: Array<DetectedSuite>) => picked.map((s) => s.kind);

const unit = suite("vitest", ["src/a.test.ts"]);
const e2e = suite("playwright", ["e2e/checkout.spec.ts"]);
const py = suite("pytest", ["backend/test_api.py"]);

test("a whole-workspace run covers every suite, primary first", () => {
  for (const mode of ["all", "affected"] as const) {
    expect(kinds(suitesToRun(detected([unit, e2e, py]), mode, false))).toEqual(["vitest", "playwright", "pytest"]);
  }
});

test("a suite over files an earlier suite owns is left out", () => {
  // vitest and bun both claim the same files; only the primary can run them.
  const r = detected([unit, suite("bun", ["src/a.test.ts"]), e2e]);
  expect(kinds(suitesToRun(r, "affected", false))).toEqual(["vitest", "playwright"]);
  expect(kinds(suitesToRun(detected([unit, suite("cargo-test", [])]), "all", false))).toEqual(["vitest"]);
});

test("a chosen runner or a file list runs one suite", () => {
  const all = [unit, e2e, py];
  expect(kinds(suitesToRun(detected(all), "affected", true))).toEqual(["vitest"]);
  expect(kinds(suitesToRun(detected(all, true), "affected", false))).toEqual(["vitest"]);
  expect(kinds(suitesToRun(detected(all), "files", false))).toEqual(["vitest"]);
});

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-suites-"));
const web = makeWebHandler({ dataDir });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
});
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

test("affected runs the second-language suite too, and reports each suite", async () => {
  const { workspaceId, detected } = await post("/v0/upload_test", {
    files: {
      "bun.lock": "",
      "package.json": "{}",
      "a.test.ts": `import { expect, test } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n`,
      "pyproject.toml": "[tool.pytest.ini_options]\n",
      "backend/test_api.py": "def test_ok():\n    assert True\n",
    },
  });
  expect(detected.kind).toBe("bun");

  const r = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect(r.suites.map((s: any) => s.runner)).toEqual(["bun", "pytest"]);
  const [bun, pytest] = r.suites;
  expect([bun.ok, bun.passed, bun.selection.coverage]).toEqual([true, 1, "full"]);
  // pytest ran (it may not be installed here); either way the run is not green without it.
  expect(pytest.executedShards).toBe(1);
  if (!Bun.which("pytest")) {
    // A runner that is not installed fails its shard with a message, not the whole request.
    expect([pytest.ok, pytest.shards[0].exitCode]).toEqual([false, 127]);
    expect(pytest.shards[0].stderr).toContain("pytest not found");
  }
  expect(r.ok).toBe(bun.ok && pytest.ok);
  expect(r.shards.length).toBe(bun.shards.length + pytest.shards.length);
  expect(r.totalTestsInRepo).toBe(2);

  // A chosen runner still runs only that suite.
  const one = await post("/v0/run_test", { workspaceId, mode: "affected", runner: "bun" });
  expect(one.suites.map((s: any) => s.runner)).toEqual(["bun"]);
});
