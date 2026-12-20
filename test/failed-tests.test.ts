import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { ShardResult, TestCaseResult } from "../src/schema.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { failedTestsOf, MAX_FAILED_TESTS, parseJunit } from "../src/services/test-report.ts";
import { makeWebHandler } from "../src/server.ts";

// Real reports: pytest 9.2 (`-o junit_family=xunit1 --junitxml`) and vitest 4 (`--reporter=junit`).
const PYTEST_JUNIT = `<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="2" skipped="0" tests="3" time="0.022"><testcase classname="tests.test_x" name="test_ok" file="tests/test_x.py" line="0" time="0.000" /><testcase classname="tests.test_x" name="test_bad" file="tests/test_x.py" line="3" time="0.000"><failure message="AssertionError: one is not two&#10;assert 1 == 2">def test_bad():
&gt;       assert 1 == 2, "one is not two"
E       AssertionError: one is not two

tests/test_x.py:5: AssertionError</failure></testcase><testcase classname="tests.test_x.TestGroup" name="test_inner" file="tests/test_x.py" line="7" time="0.000"><failure message="ValueError: boom &lt;&amp;&gt;">    def test_inner(self):
&gt;       raise ValueError("boom &lt;&amp;&gt;")

tests/test_x.py:9: ValueError</failure></testcase></testsuite></testsuites>`;

const VITEST_JUNIT = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="3" failures="1" errors="0" time="0.008">
    <testsuite name="test/a.test.ts" tests="3" failures="1" errors="0" skipped="0" time="0.008">
        <testcase classname="test/a.test.ts" name="group &gt; adds" time="0.001">
        </testcase>
        <testcase classname="test/a.test.ts" name="group &gt; breaks" time="0.005">
            <failure message="expected 1 to be 3 // Object.is equality" type="AssertionError">
AssertionError: expected 1 to be 3 // Object.is equality
 ❯ test/a.test.ts:2:101
            </failure>
        </testcase>
        <testcase classname="test/a.test.ts" name="top" time="0.0001">
        </testcase>
    </testsuite>
</testsuites>`;

describe("parseJunit for vitest and pytest", () => {
  test("pytest xunit1: class kept in the name, 1-based lines, kind from the message", () => {
    expect(parseJunit(PYTEST_JUNIT, { zeroBasedLines: true })).toEqual([
      { id: "tests/test_x.py::test_ok", file: "tests/test_x.py", name: "test_ok", status: "passed", line: 1 },
      {
        id: "tests/test_x.py::test_bad",
        file: "tests/test_x.py",
        name: "test_bad",
        status: "failed",
        kind: "AssertionError",
        message: "AssertionError: one is not two\nassert 1 == 2",
        line: 5,
      },
      {
        id: "tests/test_x.py::TestGroup > test_inner",
        file: "tests/test_x.py",
        name: "TestGroup > test_inner",
        status: "failed",
        kind: "ValueError",
        message: "ValueError: boom <&>",
        line: 9,
      },
    ]);
  });

  test("vitest: file from the suite, describe path from the name", () => {
    const tests = parseJunit(VITEST_JUNIT)!;
    expect(tests.map((t) => [t.id, t.status])).toEqual([
      ["test/a.test.ts::group > adds", "passed"],
      ["test/a.test.ts::group > breaks", "failed"],
      ["test/a.test.ts::top", "passed"],
    ]);
    expect(tests[1]).toMatchObject({ kind: "AssertionError", line: 2 });
  });
});

describe("failedTestsOf", () => {
  const tc = (id: string, status: TestCaseResult["status"]): TestCaseResult => ({ id, file: "f", name: id, status });
  const shard = (over: Partial<ShardResult>): ShardResult =>
    ({ ok: true, failed: 0, cached: false, ...over }) as ShardResult;

  test("lists failed ids in shard order, once each", () => {
    expect(
      failedTestsOf([
        shard({ ok: false, failed: 2, tests: [tc("a", "failed"), tc("b", "passed"), tc("c", "failed")] }),
        shard({ cached: true }), // a cached pass carries no test cases
        shard({ ok: false, failed: 1, tests: [tc("a", "failed"), tc("d", "failed")] }),
      ]),
    ).toEqual(["a", "c", "d"]);
    expect(failedTestsOf([shard({ tests: [tc("a", "passed")] })])).toEqual([]);
  });

  test("absent when a failing shard has no test cases (timeout, unreadable report)", () => {
    expect(failedTestsOf([shard({ ok: false, failed: 0, tests: [tc("a", "failed")] }), shard({ ok: false })])).toBeUndefined();
  });

  test("capped", () => {
    const many = Array.from({ length: MAX_FAILED_TESTS + 5 }, (_, i) => tc(`t${i}`, "failed"));
    expect(failedTestsOf([shard({ ok: false, failed: many.length, tests: many })])).toHaveLength(MAX_FAILED_TESTS);
  });
});

test("a missing runner still says so, through the report wrapper", async () => {
  const detector = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* RunnerDetector;
    }).pipe(Effect.provide(RunnerDetectorLive)),
  );
  const { cmd } = detector.buildShardCommand({ rootDir: "/x", runner: "pytest", files: ["t.py"], shardIndex: 0, shardCount: 1 });
  const proc = Bun.spawn(cmd.map((a) => (a === "pytest" ? "testfaf-no-such-runner" : a)), { stderr: "pipe", stdout: "pipe" });
  expect(await proc.exited).toBe(127);
  expect(await new Response(proc.stderr).text()).toBe(
    "[testfaf] testfaf-no-such-runner not found: install it to run these tests\n",
  );
});

describe("run_test reports failedTests", () => {
  const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-failed-tests-"));
  const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-failed-tests-src-"));
  const web = makeWebHandler({ dataDir });
  afterAll(async () => {
    await web.dispose();
    Fs.rmSync(dataDir, { recursive: true, force: true });
    Fs.rmSync(scratch, { recursive: true, force: true });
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

  test("bun: failing ids on the run and its suite; [] once green", async () => {
    const failing = `import { expect, test, describe } from "bun:test";
describe("refund", () => {
  test("caps at the total", () => expect(Math.min(10, 40)).toBe(40));
  test("keeps the amount", () => expect(4).toBe(4));
});
test("top level", () => { throw new TypeError("nope"); });
`;
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "bun",
      files: { "package.json": "{}", "test/refund.test.ts": failing },
    });
    const red = await post("/v0/run_test", { workspaceId, mode: "all" });
    expect(red.ok).toBe(false);
    expect(red.failedTests).toEqual(["test/refund.test.ts::refund > caps at the total", "test/refund.test.ts::top level"]);
    expect(red.suites[0].failedTests).toEqual(red.failedTests);

    await post("/v0/modify_test", {
      workspaceId,
      files: { "test/refund.test.ts": `import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n` },
    });
    const green = await post("/v0/run_test", { workspaceId, mode: "all" });
    expect(green.ok).toBe(true);
    expect(green.failedTests).toEqual([]);
  });

  test("vitest: failing ids from a real vitest run", async () => {
    const root = Path.join(scratch, "vt");
    Fs.mkdirSync(Path.join(root, "test"), { recursive: true });
    Fs.writeFileSync(Path.join(root, "package.json"), '{"type":"module"}');
    Fs.writeFileSync(
      Path.join(root, "test/a.test.ts"),
      `import { describe, expect, test } from "vitest";\ndescribe("group", () => { test("adds", () => expect(1 + 1).toBe(2)); test("breaks", () => expect(1).toBe(3)); });\n`,
    );
    // testfaf's own vitest, so the workspace needs no install.
    Fs.symlinkSync(Path.resolve(import.meta.dir, "../node_modules"), Path.join(root, "node_modules"));
    const { workspaceId } = await post("/v0/upload_test", { runner: "vitest", sourceDir: root });
    const run = await post("/v0/run_test", { workspaceId, mode: "all" });
    expect(run.ok).toBe(false);
    expect(run.failedTests).toEqual(["test/a.test.ts::group > breaks"]);
    expect(run.failed).toBe(1); // counts still come from the default reporter
  });

  test.skipIf(!Bun.which("pytest"))("pytest: failing ids, class included", async () => {
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "pytest",
      files: {
        "pyproject.toml": "[tool.pytest.ini_options]\n",
        "tests/test_x.py": `def test_ok():\n    assert True\n\nclass TestGroup:\n    def test_inner(self):\n        raise ValueError("boom")\n`,
      },
    });
    const run = await post("/v0/run_test", { workspaceId, mode: "all" });
    expect(run.ok).toBe(false);
    expect(run.failedTests).toEqual(["tests/test_x.py::TestGroup > test_inner"]);
    expect(run.shards[0].tests[1]).toMatchObject({ kind: "ValueError", line: 6 });
    expect(run.failed).toBe(1);
  });
});
