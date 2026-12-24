import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { classifyTest, loadErrorOf, splitDelta } from "../src/services/fail-before.ts";
import { extractJestJson, extractJunit, JEST_JSON_MARKER, parseJestJson, parseJunit } from "../src/services/test-report.ts";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-fail-before-"));
const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-fail-before-scratch-"));
const web = makeWebHandler({ dataDir });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
  Fs.rmSync(scratch, { recursive: true, force: true });
});
const call = async (method: string, path: string, body?: unknown) =>
  (await (
    await web.handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
  ).json()) as any;
const post = (path: string, body: unknown) => call("POST", path, body);

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="5">
  <testsuite name="test/a.test.ts" file="test/a.test.ts" tests="5">
    <testcase name="top" classname="" file="test/a.test.ts" line="2" />
    <testsuite name="outer" file="test/a.test.ts" line="3">
      <testsuite name="inner" file="test/a.test.ts" line="3">
        <testcase name="deep" classname="inner &gt; outer" file="test/a.test.ts" line="4">
          <failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: 2&#10;Received: 1&#10;">AssertionError: expect(received).toBe(expected)</failure>
        </testcase>
      </testsuite>
    </testsuite>
    <testcase name="throws" classname="" file="test/a.test.ts" line="6">
      <failure type="TypeError" message="undefined is not an object (evaluating &apos;(void 0).x&apos;)">TypeError: undefined is not an object&#10;      at test/a.test.ts:6:30&#10;</failure>
    </testcase>
    <testcase name="later" classname="" file="test/a.test.ts" line="7">
      <skipped />
    </testcase>
    <testcase name="timeout" classname="" file="test/a.test.ts" line="8">
      <failure type="TimeoutError" message="test timed out" />
    </testcase>
  </testsuite>
</testsuites>
`;

describe("per-test results from a JUnit report", () => {
  test("parses each test case with its describe path, status and failure", () => {
    const tests = parseJunit(JUNIT)!;
    expect(tests.map((t) => [t.id, t.status])).toEqual([
      ["test/a.test.ts::top", "passed"],
      ["test/a.test.ts::outer > inner > deep", "failed"],
      ["test/a.test.ts::throws", "failed"],
      ["test/a.test.ts::later", "skipped"],
      ["test/a.test.ts::timeout", "failed"],
    ]);
    expect(tests[1]).toMatchObject({
      file: "test/a.test.ts",
      name: "outer > inner > deep",
      kind: "AssertionError",
      message: "expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1",
      line: 4,
    });
    // The line of the failing frame in the test file beats the line the test starts on.
    expect(tests[2]).toMatchObject({ kind: "TypeError", message: "undefined is not an object (evaluating '(void 0).x')", line: 6 });
  });

  test("keeps failure messages short", () => {
    const long = JUNIT.replace("test timed out", "x".repeat(1000));
    expect(parseJunit(long)![4]!.message!.length).toBeLessThanOrEqual(300);
  });

  test("takes the report off the end of stdout and leaves the rest", () => {
    expect(extractJunit(`hello\n${JUNIT}`)).toEqual({ xml: JUNIT.trimEnd(), rest: "hello\n" });
    expect(extractJunit("no report here")).toEqual({ xml: null, rest: "no report here" });
    // A report cut off by the output limit is left alone.
    const cut = `${JUNIT.slice(0, 200)}\n... [truncated 999 chars]`;
    expect(extractJunit(cut)).toEqual({ xml: null, rest: cut });
  });

  test("derives pytest AssertionError kind from the stack frame and anchors file frame matches", () => {
    const pyBareAssert = `<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" tests="1" failures="1"><testcase classname="tests.test_cap" name="test_caps" file="tests/test_cap.py" line="2"><failure message="assert 40 == 10&#10; +  where 40 = refund(10, 40)">def test_caps():
&gt;       assert refund(10, 40) == 10
E       assert 40 == 10

tests/test_cap.py:4: AssertionError</failure></testcase></testsuite></testsuites>`;
    expect(parseJunit(pyBareAssert, { zeroBasedLines: true })).toEqual([
      {
        id: "tests/test_cap.py::test_caps",
        file: "tests/test_cap.py",
        name: "test_caps",
        status: "failed",
        kind: "AssertionError",
        message: "assert 40 == 10\n +  where 40 = refund(10, 40)",
        line: 4,
      },
    ]);

    const shadowedFrame = `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="a.test.ts"><testcase name="t" file="a.test.ts" line="2"><failure type="AssertionError" message="nope">AssertionError: nope
    at extra.test.ts:99:1
    at a.test.ts:7:5</failure></testcase></testsuite></testsuites>`;
    expect(parseJunit(shadowedFrame)?.[0]?.line).toBe(7);
  });
});

const JEST_JSON = JSON.stringify({
  numFailedTestSuites: 1,
  numFailedTests: 2,
  numPassedTests: 1,
  numPendingTests: 1,
  success: false,
  testResults: [
    {
      name: "/work/test/a.test.ts",
      status: "failed",
      message: "",
      assertionResults: [
        { ancestorTitles: [], title: "top", status: "passed", location: { line: 2, column: 1 }, failureMessages: [] },
        {
          ancestorTitles: ["outer", "inner"],
          title: "deep",
          status: "failed",
          location: { line: 4, column: 3 },
          failureMessages: [
            "Error: \u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22mtoBe\u001b[2m(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m)\u001b[22m\n\nExpected: 10\nReceived: 40\n    at Object.toBe (/work/test/a.test.ts:6:31)\n    at Promise.then.completed (/work/node_modules/jest-circus/build/utils.js:298:28)",
          ],
        },
        {
          ancestorTitles: [],
          title: "throws",
          status: "failed",
          location: { line: 8, column: 1 },
          failureMessages: [
            "TypeError: Cannot read properties of undefined (reading 'boom')\n    at Object.boom (/work/test/a.test.ts:9:42)",
          ],
        },
        { ancestorTitles: [], title: "later", status: "pending", location: { line: 11, column: 1 }, failureMessages: [] },
      ],
    },
  ],
});

describe("per-test results from a Jest JSON report", () => {
  test("parses each test case with describe path, status, kind, ANSI-free message, and stack frame line", () => {
    const tests = parseJestJson(JEST_JSON, { shardFiles: ["test/a.test.ts"] })!;
    expect(tests.map((t) => [t.id, t.status])).toEqual([
      ["test/a.test.ts::top", "passed"],
      ["test/a.test.ts::outer > inner > deep", "failed"],
      ["test/a.test.ts::throws", "failed"],
      ["test/a.test.ts::later", "skipped"],
    ]);
    expect(tests[0]).toMatchObject({ file: "test/a.test.ts", line: 2 });
    // Stack frame line (6) beats test start location (4).
    expect(tests[1]).toMatchObject({
      file: "test/a.test.ts",
      name: "outer > inner > deep",
      kind: "AssertionError",
      message: "expect(received).toBe(expected)\n\nExpected: 10\nReceived: 40",
      line: 6,
    });
    expect(tests[2]).toMatchObject({
      kind: "TypeError",
      message: "Cannot read properties of undefined (reading 'boom')",
      line: 9,
    });
  });

  test("takes the JSON report off the end of stdout and leaves truncated output alone", () => {
    expect(extractJestJson(`hello\n\n${JEST_JSON_MARKER}\n${JEST_JSON}`)).toEqual({
      json: JEST_JSON,
      rest: "hello\n",
    });
    expect(extractJestJson(`\n${JEST_JSON_MARKER}\n${JEST_JSON}`)).toEqual({ json: JEST_JSON, rest: "" });
    expect(extractJestJson("no report here")).toEqual({ json: null, rest: "no report here" });
    const cut = `\n${JEST_JSON_MARKER}\n${JEST_JSON.slice(0, 100)}\n... [truncated 500 chars]`;
    expect(extractJestJson(cut)).toEqual({ json: null, rest: cut });
  });
});

describe("splitting the changes into tests and source", () => {
  test("test files, fixtures, conftest, testdata and helpers are on the test side; snapshots on neither", () => {
    const split = splitDelta(
      [
        "src/refund.ts",
        "test/refund.test.ts",
        "test/helpers.ts",
        "fixtures/order.json",
        "pkg/conftest.py",
        "pkg/testdata/in.txt",
        "src/test-utils.ts",
        "test/__snapshots__/refund.test.ts.snap",
        "src/view.snap",
        "package.json",
      ],
      ["test/refund.test.ts"],
    );
    expect(split).toEqual({
      testDelta: [
        "fixtures/order.json",
        "pkg/conftest.py",
        "pkg/testdata/in.txt",
        "src/test-utils.ts",
        "test/helpers.ts",
        "test/refund.test.ts",
      ],
      srcDelta: ["package.json", "src/refund.ts"],
      snapshots: ["src/view.snap", "test/__snapshots__/refund.test.ts.snap"],
    });
  });
});

describe("test verdicts", () => {
  const after = { id: "t.test.ts::x", file: "t.test.ts", name: "x", status: "passed" as const };
  const failed = (kind: string, message: string) => ({ ...after, status: "failed" as const, kind, message });
  const verdict = (input: Partial<Parameters<typeof classifyTest>[0]>) =>
    classifyTest({ after, before: null, rerun: null, reaches: [], ...input });

  test("a failure after the change is an ordinary failure", () => {
    expect(verdict({ after: failed("AssertionError", "nope") }).verdict).toBe("fails_after");
  });
  test("passing on both builds does not catch the change", () => {
    expect(verdict({ before: after })).toMatchObject({ verdict: "passes_on_both", confidence: "high" });
  });
  test("an assertion on before, in a test that reaches the changed source, fails correctly", () => {
    const v = verdict({ before: failed("AssertionError", "expect(received).toBe(expected)"), reaches: ["src/refund.ts"] });
    expect(v).toMatchObject({ verdict: "fails_correctly", confidence: "medium" });
    expect(v.reason).toContain("src/refund.ts");
  });
  test("without the import link to the changed source the verdict holds with low confidence", () => {
    expect(verdict({ before: failed("AssertionError", "x"), reaches: null })).toMatchObject({
      verdict: "fails_correctly",
      confidence: "low",
    });
    expect(verdict({ before: failed("AssertionError", "x"), reaches: [] }).confidence).toBe("low");
  });
  test("a crash or a timeout is the wrong reason", () => {
    expect(verdict({ before: failed("TypeError", "undefined is not an object") }).verdict).toBe("fails_wrong_reason");
    expect(verdict({ before: failed("AttributeError", "'NoneType' object has no attribute 'boom'") }).verdict).toBe(
      "fails_wrong_reason",
    );
    expect(verdict({ before: failed("TimeoutError", "test timed out") }).verdict).toBe("fails_wrong_reason");
  });
  test("a missing symbol, a file that did not load, a skip or a snapshot gives no conclusion", () => {
    expect(verdict({ before: failed("TypeError", "refund is not a function") }).verdict).toBe("errors_on_before");
    expect(verdict({ before: failed("AttributeError", "module 'src.refund' has no attribute 'limit'") }).verdict).toBe(
      "errors_on_before",
    );
    expect(verdict({ before: failed("SyntaxError", "Export named 'refund' not found in module") }).verdict).toBe(
      "errors_on_before",
    );
    expect(verdict({ before: failed("Error", "Snapshot creation is disabled in CI environments") }).verdict).toBe(
      "errors_on_before",
    );
    expect(verdict({ before: { ...after, status: "skipped" } }).verdict).toBe("errors_on_before");
    const missing = verdict({ before: null, loadError: "Cannot find module './missing'" });
    expect(missing.verdict).toBe("errors_on_before");
    expect(missing.reason).toContain("Cannot find module");
  });
  test("a failure on before that passes when rerun is flaky", () => {
    expect(verdict({ before: failed("AssertionError", "x"), rerun: after }).verdict).toBe("flaky_on_before");
  });
});

describe("why a file did not load, from bun's stderr", () => {
  const RULE = "-------------------------------";
  const failed = (file: string, ...error: Array<string>) =>
    ["", `${file}:`, "", "# Unhandled error between tests", RULE, ...error, RULE, ""].join("\n");

  test("reads any error name and skips the source lines and logs", () => {
    const stderr = failed("a.test.ts", " 9 | x();", "10 | throw new NotReady(`error: no`);", "           ^", "NotReady: boom", "more");
    expect(loadErrorOf("a.test.ts", stderr)).toBe("NotReady: boom");
    expect(loadErrorOf("b.test.ts", `\nb.test.ts:\nerror: only a log\n${stderr}`)).toBeUndefined();
  });

  test("does not take another file's error", () => {
    const stderr = failed("a.test.ts", "error: Cannot find module './x'");
    expect(loadErrorOf("b.test.ts", stderr)).toBeUndefined();
    expect(loadErrorOf("a.test.ts", stderr)).toBe("Cannot find module './x'");
  });

  test("falls back to bun's own error when it stopped before any file", () => {
    expect(loadErrorOf("a.test.ts", 'error: preload not found "./setup.ts"\n')).toBe('preload not found "./setup.ts"');
  });

  test("reads jest and pytest load/collection errors", () => {
    const jestStderr = [
      "FAIL test/module.test.ts",
      "  ● Test suite failed to run",
      "",
      "    Cannot find module '../src/limit' from 'test/module.test.ts'",
      "",
      "      1 | import { limit } from '../src/limit';",
    ].join("\n");
    expect(loadErrorOf("test/module.test.ts", jestStderr, "", "jest")).toBe(
      "Cannot find module '../src/limit' from 'test/module.test.ts'",
    );
    expect(loadErrorOf("test/other.test.ts", jestStderr, "", "jest")).toBeUndefined();

    const pytestStdout = [
      "==================================== ERRORS ====================================",
      "____________________ ERROR collecting tests/test_limit.py ______________________",
      "ImportError while importing test module '/tmp/tests/test_limit.py'.",
      "tests/test_limit.py:1: in <module>",
      "    from src.refund import limit",
      "E   ImportError: cannot import name 'limit' from 'src.refund' (/tmp/src/refund.py)",
      "=========================== short test summary info ============================",
    ].join("\n");
    expect(loadErrorOf("tests/test_limit.py", "", pytestStdout, "pytest")).toBe(
      "ImportError: cannot import name 'limit' from 'src.refund' (/tmp/src/refund.py)",
    );
    expect(loadErrorOf("tests/test_other.py", "", pytestStdout, "pytest")).toBeUndefined();
  });
});

// The upload holds a bug: refunds of more than the order total are allowed.
const BUGGY = `export const refund = (total: number, amount: number) => amount;\nexport const label = () => "Refund";\n`;
const FIXED = `export const refund = (total: number, amount: number) => Math.min(total, amount);\nexport const label = () => "Refund";\nexport const limit = (total: number) => total;\n`;
const OLD_TEST = `import { expect, test } from "bun:test";\nimport { refund } from "../src/refund";\ntest("refunds the amount", () => expect(refund(10, 4)).toBe(4));\n`;
const NEW_TEST = `import { expect, test } from "bun:test";
import { label, refund } from "../src/refund";
test("caps the refund at the total", () => expect(refund(10, 40)).toBe(10));
test("keeps the label", () => expect(label()).toBe("Refund"));
test("crashes on before", () => { const r = refund(10, 40); if (r !== 10) (undefined as any).boom; });
`;
const NEW_SYMBOL_TEST = `import { expect, test } from "bun:test";\nimport { limit } from "../src/refund";\ntest("has a limit", () => expect(limit(5)).toBe(5));\n`;

const uploadGreen = async (extra: Record<string, string> = {}) => {
  const { workspaceId, revisionId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "src/refund.ts": BUGGY, "test/refund.test.ts": OLD_TEST, ...extra },
  });
  const first = await post("/v0/run_test", { workspaceId });
  expect(first.ok).toBe(true);
  return { workspaceId: workspaceId as string, root: revisionId as string };
};
const verdicts = (r: any) => Object.fromEntries(r.failBefore.tests.map((t: any) => [t.id, t.verdict]));

describe("fail-before on run_test", () => {
  test("bun shards report each test and keep the report out of stdout", async () => {
    const { workspaceId } = await uploadGreen();
    const r = await post("/v0/run_test", { workspaceId });
    expect(r.shards[0].tests).toEqual([
      { id: "test/refund.test.ts::refunds the amount", file: "test/refund.test.ts", name: "refunds the amount", status: "passed", line: 3 },
    ]);
    expect(r.shards[0].stdout).not.toContain("<testsuites");
    // Nothing changed since the upload, so there is nothing to judge.
    expect(r.failBefore).toBeUndefined();
  });

  test("a fix with new tests gets a verdict for each new test, and ok is untouched", async () => {
    const { workspaceId, root } = await uploadGreen();
    const fix = await post("/v0/modify_test", {
      workspaceId,
      files: { "src/refund.ts": FIXED, "test/cap.test.ts": NEW_TEST, "test/limit.test.ts": NEW_SYMBOL_TEST },
    });
    const r = await post("/v0/run_test", { workspaceId, mode: "affected" });
    expect(r.ok).toBe(true);
    expect(r.failBefore).toMatchObject({
      before: root,
      testDelta: ["test/cap.test.ts", "test/limit.test.ts"],
      srcDelta: ["src/refund.ts"],
    });
    expect(verdicts(r)).toEqual({
      "test/cap.test.ts::caps the refund at the total": "fails_correctly",
      "test/cap.test.ts::keeps the label": "passes_on_both",
      "test/cap.test.ts::crashes on before": "fails_wrong_reason",
      "test/limit.test.ts::has a limit": "errors_on_before",
    });
    const capped = r.failBefore.tests.find((t: any) => t.verdict === "fails_correctly");
    expect(capped).toMatchObject({
      file: "test/cap.test.ts",
      confidence: "medium",
      after: { status: "passed" },
      before: { status: "failed", kind: "AssertionError", file: "test/cap.test.ts" },
    });
    expect(capped.before.message).toContain("Expected: 10");
    // The same block sits on the suite it belongs to.
    expect(r.suites[0].failBefore).toEqual(r.failBefore);

    // The overlay is never latest and is not counted as a revision of the workspace.
    const summary = await call("GET", `/v0/workspaces/${workspaceId}`);
    expect([summary.latestRevisionId, summary.revisionCount]).toEqual([fix.revisionId, 2]);
    expect(r.failBefore.overlayRevisionId).not.toBe(fix.revisionId);
  });

  test("asking again does not run the old build again", async () => {
    const counter = Path.join(scratch, "before-runs.txt");
    Fs.writeFileSync(counter, "");
    // The old build leaves a mark each time it is loaded; the fix does not.
    const marking = `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(counter)}, "x");\n${BUGGY}`;
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "bun",
      files: { "package.json": "{}", "src/refund.ts": marking, "test/refund.test.ts": OLD_TEST },
    });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
    await post("/v0/modify_test", { workspaceId, files: { "src/refund.ts": FIXED, "test/cap.test.ts": NEW_TEST } });

    const before = Fs.readFileSync(counter, "utf-8").length;
    const first = await post("/v0/run_test", { workspaceId });
    const ran = Fs.readFileSync(counter, "utf-8").length;
    expect(ran).toBeGreaterThan(before);
    const second = await post("/v0/run_test", { workspaceId });
    expect(Fs.readFileSync(counter, "utf-8").length).toBe(ran);
    expect(second.failBefore).toEqual(first.failBefore);
  });

  for (const env of [
    { FORCE_COLOR: "0", GITHUB_ACTIONS: "" },
    { FORCE_COLOR: "1", GITHUB_ACTIONS: "" },
    { FORCE_COLOR: "0", GITHUB_ACTIONS: "true" },
    { FORCE_COLOR: "1", GITHUB_ACTIONS: "true" },
  ]) {
    test(`says why each test file did not load on before (${JSON.stringify(env)})`, async () => {
      // Different content per case, so none is answered from another's cached result.
      const { workspaceId } = await uploadGreen({ "env.json": JSON.stringify(env) });
      const importing = (from: string, body: string) =>
        `import { expect, test } from "bun:test";\nimport * as all from "${from}";\n${body};\ntest("t", () => expect(1).toBe(1));\n`;
      await post("/v0/modify_test", {
        workspaceId,
        files: {
          "src/refund.ts": FIXED,
          "src/limit.ts": FIXED,
          "test/export.test.ts": NEW_SYMBOL_TEST,
          "test/module.test.ts": importing("../src/limit", "all.limit(5)"),
          "test/call.test.ts": importing("../src/refund", "(all as any).limit(5)"),
        },
      });
      const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
      Object.assign(process.env, env);
      try {
        // One shard, so each file must get its own error and not its neighbour's.
        const r = await post("/v0/run_test", { workspaceId, shards: 1 });
        expect(r.ok).toBe(true);
        const reasons = Object.fromEntries(r.failBefore.tests.map((t: any) => [t.id.split("::")[0], t.reason]));
        expect(reasons).toEqual({
          "test/export.test.ts": expect.stringMatching(/^Did not load on before: SyntaxError: Export named 'limit' not found/),
          "test/module.test.ts": expect.stringMatching(/^Did not load on before: Cannot find module '..\/src\/limit'/),
          "test/call.test.ts": expect.stringMatching(/^Did not load on before: TypeError: all\.limit is not a function/),
        });
      } finally {
        for (const [k, v] of saved) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  }

  test("a change to tests only is not judged", async () => {
    const { workspaceId, root } = await uploadGreen();
    await post("/v0/modify_test", { workspaceId, files: { "test/cap.test.ts": NEW_TEST.replace("toBe(10)", "toBe(40)") } });
    const r = await post("/v0/run_test", { workspaceId });
    expect(r.failBefore).toEqual({
      before: root,
      testDelta: ["test/cap.test.ts"],
      srcDelta: [],
      skipped: "no_source_change",
      tests: [],
    });
  });

  test("before is the last green revision, not the immediate parent", async () => {
    const { workspaceId, root } = await uploadGreen();
    // The agent fixes the source first, without running, then adds the test.
    await post("/v0/modify_test", { workspaceId, files: { "src/refund.ts": FIXED } });
    await post("/v0/modify_test", { workspaceId, files: { "test/cap.test.ts": NEW_TEST } });
    const r = await post("/v0/run_test", { workspaceId });
    expect(r.failBefore.before).toBe(root);
    expect(r.failBefore.srcDelta).toEqual(["src/refund.ts"]);
    expect(verdicts(r)["test/cap.test.ts::caps the refund at the total"]).toBe("fails_correctly");
  });

  test("a test that fails after the change is an ordinary failure, and ok stays false", async () => {
    const { workspaceId } = await uploadGreen();
    await post("/v0/modify_test", {
      workspaceId,
      files: { "src/refund.ts": FIXED, "test/cap.test.ts": NEW_TEST.replace("toBe(10)", "toBe(11)") },
    });
    const r = await post("/v0/run_test", { workspaceId });
    expect(r.ok).toBe(false);
    expect(verdicts(r)["test/cap.test.ts::caps the refund at the total"]).toBe("fails_after");
  });

  test("a failure on before that clears on a rerun is flaky", async () => {
    const seen = Path.join(scratch, "flaky-seen");
    Fs.rmSync(seen, { force: true });
    // On the old build, the first call fails and every later one passes.
    const flakyOld = `import { existsSync, writeFileSync } from "node:fs";\nexport const ready = () => { if (existsSync(${JSON.stringify(seen)})) return true; writeFileSync(${JSON.stringify(seen)}, ""); return false; };\n`;
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "bun",
      files: { "package.json": "{}", "src/ready.ts": flakyOld, "test/old.test.ts": OLD_TEST, "src/refund.ts": BUGGY },
    });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
    await post("/v0/modify_test", {
      workspaceId,
      files: {
        "src/ready.ts": "export const ready = () => true;\n",
        "test/ready.test.ts": `import { expect, test } from "bun:test";\nimport { ready } from "../src/ready";\ntest("is ready", () => expect(ready()).toBe(true));\n`,
      },
    });
    const r = await post("/v0/run_test", { workspaceId });
    expect(verdicts(r)).toEqual({ "test/ready.test.ts::is ready": "flaky_on_before" });
  });

  test("vitest: failBefore works end to end with stack frame line and preserves file timings", async () => {
    const root = Path.join(scratch, "vitest-fb");
    Fs.mkdirSync(Path.join(root, "src"), { recursive: true });
    Fs.mkdirSync(Path.join(root, "test"), { recursive: true });
    Fs.writeFileSync(Path.join(root, "package.json"), '{"type":"module"}');
    Fs.writeFileSync(Path.join(root, "src/refund.ts"), BUGGY);
    Fs.writeFileSync(Path.join(root, "test/refund.test.ts"), OLD_TEST.replace('"bun:test"', '"vitest"'));
    Fs.symlinkSync(Path.resolve(import.meta.dir, "../node_modules"), Path.join(root, "node_modules"));

    const { workspaceId, root: rootRev } = await (async () => {
      const up = await post("/v0/upload_test", { runner: "vitest", sourceDir: root });
      const first = await post("/v0/run_test", { workspaceId: up.workspaceId });
      expect(first.ok).toBe(true);
      // Per-file timing output from the default reporter is still parsed.
      expect(first.shards[0].workStartAt).toBeDefined();
      return { workspaceId: up.workspaceId as string, root: up.revisionId as string };
    })();

    const vtNew = NEW_TEST.replace('"bun:test"', '"vitest"');
    const vtLimit = NEW_SYMBOL_TEST.replace('"bun:test"', '"vitest"');
    const vtMissing = `import { expect, test } from "vitest";\nimport { limit } from "../src/limit";\ntest("from new module", () => expect(limit(5)).toBe(5));\n`;
    await post("/v0/modify_test", {
      workspaceId,
      files: {
        "src/refund.ts": FIXED,
        "src/limit.ts": FIXED,
        "test/cap.test.ts": vtNew,
        "test/limit.test.ts": vtLimit,
        "test/missing.test.ts": vtMissing,
      },
    });
    const r = await post("/v0/run_test", { workspaceId, mode: "affected", shards: 1 });
    expect(r.ok).toBe(true);
    expect(r.failBefore).toMatchObject({
      before: rootRev,
      testDelta: ["test/cap.test.ts", "test/limit.test.ts", "test/missing.test.ts"],
      srcDelta: ["src/limit.ts", "src/refund.ts"],
    });
    expect(verdicts(r)).toEqual({
      "test/cap.test.ts::caps the refund at the total": "fails_correctly",
      "test/cap.test.ts::keeps the label": "passes_on_both",
      "test/cap.test.ts::crashes on before": "fails_wrong_reason",
      "test/limit.test.ts::has a limit": "errors_on_before",
      "test/missing.test.ts::from new module": "errors_on_before",
    });
    const capped = r.failBefore.tests.find((t: any) => t.verdict === "fails_correctly");
    expect(capped).toMatchObject({
      file: "test/cap.test.ts",
      confidence: "medium",
      before: { status: "failed", kind: "AssertionError", file: "test/cap.test.ts", line: 3 },
      after: { status: "passed" },
    });
    const missing = r.failBefore.tests.find((t: any) => t.file === "test/missing.test.ts");
    expect(missing.reason).toContain("Cannot find module");
    // Per-file timing output stays intact alongside the JUnit reporter.
    expect(r.shards.every((s: any) => s.workStartAt !== undefined)).toBe(true);
  }, 15_000);

  test("jest: failBefore works end to end via --json --outputFile with stack frame line", async () => {
    const root = Path.join(scratch, "jest-fb");
    Fs.mkdirSync(Path.join(root, "src"), { recursive: true });
    Fs.mkdirSync(Path.join(root, "test"), { recursive: true });
    Fs.mkdirSync(Path.join(root, "node_modules/.bin"), { recursive: true });
    Fs.writeFileSync(Path.join(root, "package.json"), '{"devDependencies":{"jest":"30"}}');
    Fs.writeFileSync(
      Path.join(root, "src/refund.js"),
      `exports.refund = (total, amount) => amount;\nexports.label = () => "Refund";\n`,
    );
    Fs.writeFileSync(
      Path.join(root, "test/refund.test.js"),
      `const { refund } = require("../src/refund");\ntest("refunds the amount", () => expect(refund(10, 4)).toBe(4));\n`,
    );
    // Minimal jest runner shim that executes the real JS test files and writes authentic
    // Jest `--json --testLocationInResults --outputFile` JSON plus Jest's stderr summary.
    const jestBin = Path.join(root, "node_modules/.bin/jest");
    Fs.writeFileSync(
      jestBin,
      `#!/usr/bin/env bun
import * as Fs from "node:fs";
import * as Path from "node:path";

const args = process.argv.slice(2);
let outputFile = "";
const files = [];
for (const a of args) {
  if (a.startsWith("--outputFile=")) outputFile = a.slice("--outputFile=".length);
  else if (!a.startsWith("-")) files.push(a);
}

const testResults = [];
let passed = 0, failed = 0, failedSuites = 0;

for (const rel of files) {
  const abs = Path.resolve(rel);
  const src = Fs.readFileSync(abs, "utf8");
  const lines = src.split("\\n");
  const cases = [];
  const registered = [];
  globalThis.test = (title, fn) => {
    const idx = lines.findIndex((l) => l.includes(JSON.stringify(title)));
    registered.push({ title, fn, line: idx >= 0 ? idx + 1 : 1 });
  };
  globalThis.expect = (received) => ({
    toBe(expected) {
      if (!Object.is(received, expected)) {
        const err = new Error(\`expect(received).toBe(expected)\\n\\nExpected: \${expected}\\nReceived: \${received}\`);
        throw err;
      }
    },
  });
  let suiteErr = "";
  try {
    delete require.cache[abs];
    require(abs);
  } catch (e) {
    suiteErr = \`  ● Test suite failed to run\\n\\n    \${e?.message ?? String(e)}\\n\`;
    failedSuites++;
    console.error(\`FAIL \${rel}\\n\${suiteErr}\`);
  }
  for (const c of registered) {
    try {
      c.fn();
      passed++;
      cases.push({ ancestorTitles: [], title: c.title, status: "passed", location: { line: c.line, column: 1 }, failureMessages: [] });
    } catch (e) {
      failed++;
      const stack = e?.stack ?? String(e);
      cases.push({ ancestorTitles: [], title: c.title, status: "failed", location: { line: c.line, column: 1 }, failureMessages: [stack] });
    }
  }
  const suiteFailed = suiteErr !== "" || cases.some((c) => c.status === "failed");
  if (suiteFailed && !suiteErr) failedSuites++;
  testResults.push({ name: abs, status: suiteFailed ? "failed" : "passed", message: suiteErr, assertionResults: cases });
}

if (outputFile) {
  Fs.writeFileSync(outputFile, JSON.stringify({
    numFailedTestSuites: failedSuites,
    numFailedTests: failed,
    numPassedTests: passed,
    success: failed === 0 && failedSuites === 0,
    testResults,
  }));
}
console.error(\`Test Suites: \${failedSuites} failed, \${testResults.length - failedSuites} passed, \${testResults.length} total\`);
console.error(\`Tests:       \${failed} failed, \${passed} passed, \${passed + failed} total\`);
process.exit(failed === 0 && failedSuites === 0 ? 0 : 1);
`,
      { mode: 0o755 },
    );

    const up = await post("/v0/upload_test", { runner: "jest", sourceDir: root });
    const first = await post("/v0/run_test", { workspaceId: up.workspaceId });
    expect(first.ok).toBe(true);
    expect(first.shards[0].tests).toEqual([
      { id: "test/refund.test.js::refunds the amount", file: "test/refund.test.js", name: "refunds the amount", status: "passed", line: 2 },
    ]);
    expect(first.shards[0].stdout).not.toContain(JEST_JSON_MARKER);

    await post("/v0/modify_test", {
      workspaceId: up.workspaceId,
      files: {
        "src/refund.js": `exports.refund = (total, amount) => Math.min(total, amount);\nexports.label = () => "Refund";\nexports.limit = (total) => total;\n`,
        "src/limit.js": `exports.limit = (total) => total;\n`,
        "test/cap.test.js": [
          `const { label, refund } = require("../src/refund");`,
          `test("caps the refund at the total", () => {`,
          `  expect(refund(10, 40)).toBe(10);`,
          `});`,
          `test("keeps the label", () => expect(label()).toBe("Refund"));`,
          `test("crashes on before", () => { const r = refund(10, 40); if (r !== 10) (undefined).boom; });`,
        ].join("\n"),
        "test/limit.test.js": `const { limit } = require("../src/refund");\ntest("has a limit", () => expect(limit(5)).toBe(5));\n`,
        "test/missing.test.js": `const { limit } = require("../src/limit");\ntest("from new module", () => expect(limit(5)).toBe(5));\n`,
      },
    });
    const r = await post("/v0/run_test", { workspaceId: up.workspaceId, mode: "affected" });
    expect(r.ok).toBe(true);
    expect(r.failBefore).toMatchObject({
      before: up.revisionId,
      testDelta: ["test/cap.test.js", "test/limit.test.js", "test/missing.test.js"],
      srcDelta: ["src/limit.js", "src/refund.js"],
    });
    expect(verdicts(r)).toEqual({
      "test/cap.test.js::caps the refund at the total": "fails_correctly",
      "test/cap.test.js::keeps the label": "passes_on_both",
      "test/cap.test.js::crashes on before": "fails_wrong_reason",
      "test/limit.test.js::has a limit": "errors_on_before",
      "test/missing.test.js::from new module": "errors_on_before",
    });
    const capped = r.failBefore.tests.find((t: any) => t.verdict === "fails_correctly");
    expect(capped).toMatchObject({
      file: "test/cap.test.js",
      confidence: "medium",
      // Line 3 is the assertion line inside the test body (line 2 is `test(...)`).
      before: { status: "failed", kind: "AssertionError", file: "test/cap.test.js", line: 3 },
      after: { status: "passed" },
    });
    const missing = r.failBefore.tests.find((t: any) => t.file === "test/missing.test.js");
    expect(missing.reason).toContain("Cannot find module");
  });

  test("pytest: failBefore works end to end via --junitxml with stack frame line", async () => {
    // Uses real pytest when installed, otherwise a python3 harness emitting authentic xunit1 JUnit XML.
    const savedPath = process.env.PATH;
    if (!Bun.which("pytest")) {
      const bin = Path.join(scratch, "py-bin");
      Fs.mkdirSync(bin, { recursive: true });
      Fs.writeFileSync(
        Path.join(bin, "pytest"),
        `#!/usr/bin/env python3
import importlib.util, inspect, os, sys, traceback
from xml.sax.saxutils import escape

junit_path = None
files = []
i = 1
while i < len(sys.argv):
    a = sys.argv[i]
    if a.startswith("--junitxml="):
        junit_path = a.split("=", 1)[1]
    elif a == "-o" or a == "-k":
        i += 1
    elif not a.startswith("-"):
        files.append(a)
    i += 1

sys.path.insert(0, os.getcwd())
cases = []
passed = failed = errors = 0
for rel in files:
    mod_name = rel[:-3].replace("/", ".")
    try:
        spec = importlib.util.spec_from_file_location(mod_name, rel)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    except Exception as e:
        errors += 1
        err_line = f"{type(e).__name__}: {e}"
        print(f"____________________ ERROR collecting {rel} ______________________")
        print(f"E   {err_line}")
        cases.append(f'<testcase classname="" name="{escape(mod_name)}" time="0.000"><error message="collection failure">{escape(err_line)}</error></testcase>')
        continue
    for name, fn in inspect.getmembers(mod, inspect.isfunction):
        if not name.startswith("test_"):
            continue
        start_line = inspect.getsourcelines(fn)[1] - 1
        try:
            fn()
            passed += 1
            cases.append(f'<testcase classname="{escape(mod_name)}" name="{escape(name)}" file="{escape(rel)}" line="{start_line}" time="0.000" />')
        except Exception as e:
            failed += 1
            tb = traceback.extract_tb(e.__traceback__)
            frame_line = next((f.lineno for f in reversed(tb) if f.filename.endswith(rel)), start_line + 1)
            msg = f"assert failed" if isinstance(e, AssertionError) and not str(e) else f"{type(e).__name__}: {e}"
            body = f"{rel}:{frame_line}: {type(e).__name__}"
            cases.append(f'<testcase classname="{escape(mod_name)}" name="{escape(name)}" file="{escape(rel)}" line="{start_line}" time="0.000"><failure message="{escape(msg)}">{escape(body)}</failure></testcase>')

if junit_path:
    xml = f'<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="{errors}" failures="{failed}" skipped="0" tests="{passed + failed + errors}">{"".join(cases)}</testsuite></testsuites>'
    with open(junit_path, "w", encoding="utf-8") as f:
        f.write(xml)
print(f"{passed} passed, {failed} failed, {errors} errors in 0.01s")
sys.exit(0 if failed == 0 and errors == 0 else 1)
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${bin}:${savedPath}`;
    }

    try {
      const { workspaceId, revisionId: rootRev } = await post("/v0/upload_test", {
        runner: "pytest",
        files: {
          "pyproject.toml": "[tool.pytest.ini_options]\n",
          "src/__init__.py": "",
          "src/refund.py": `def refund(total, amount):\n    return amount\n\ndef label():\n    return "Refund"\n`,
          "tests/test_refund.py": `from src.refund import refund\n\ndef test_refunds():\n    assert refund(10, 4) == 4\n`,
        },
      });
      const first = await post("/v0/run_test", { workspaceId });
      expect(first.ok).toBe(true);

      await post("/v0/modify_test", {
        workspaceId,
        files: {
          "src/refund.py": `def refund(total, amount):\n    return min(total, amount)\n\ndef label():\n    return "Refund"\n\ndef limit(total):\n    return total\n`,
          "tests/test_cap.py": [
            `from src.refund import label, refund`,
            ``,
            `def test_caps():`,
            `    assert refund(10, 40) == 10`,
            ``,
            `def test_label():`,
            `    assert label() == "Refund"`,
            ``,
            `def test_crash():`,
            `    r = refund(10, 40)`,
            `    if r != 10:`,
            `        raise ValueError("boom")`,
          ].join("\n"),
          "tests/test_limit.py": `from src.refund import limit\n\ndef test_has_limit():\n    assert limit(5) == 5\n`,
        },
      });
      const r = await post("/v0/run_test", { workspaceId });
      expect(r.ok).toBe(true);
      expect(r.failBefore).toMatchObject({
        before: rootRev,
        testDelta: ["tests/test_cap.py", "tests/test_limit.py"],
        srcDelta: ["src/refund.py"],
      });
      expect(verdicts(r)).toEqual({
        "tests/test_cap.py::test_caps": "fails_correctly",
        "tests/test_cap.py::test_label": "passes_on_both",
        "tests/test_cap.py::test_crash": "fails_wrong_reason",
        "tests/test_limit.py::test_has_limit": "errors_on_before",
      });
      const capped = r.failBefore.tests.find((t: any) => t.verdict === "fails_correctly");
      expect(capped).toMatchObject({
        file: "tests/test_cap.py",
        // pytest imports are not traced by the JS/TS import graph.
        confidence: "low",
        before: { status: "failed", kind: "AssertionError", file: "tests/test_cap.py", line: 4 },
        after: { status: "passed" },
      });
      const missing = r.failBefore.tests.find((t: any) => t.file === "tests/test_limit.py");
      expect(missing.reason).toContain("ImportError");
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
