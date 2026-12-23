import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { classifyTest, findExpectHint, loadErrorOf, splitDelta } from "../src/services/fail-before.ts";
import { extractJunit, parseJunit } from "../src/services/test-report.ts";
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
    expect(verdict({ before: failed("TimeoutError", "test timed out") }).verdict).toBe("fails_wrong_reason");
  });
  test("a missing symbol, a file that did not load, a skip or a snapshot gives no conclusion", () => {
    expect(verdict({ before: failed("TypeError", "refund is not a function") }).verdict).toBe("errors_on_before");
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
  test("an expect hint matching kind and messageMatches yields fails_correctly with high confidence", () => {
    const v = verdict({
      before: failed("AssertionError", "expect(received).toBe(expected)\n\nExpected: 10\nReceived: 40"),
      reaches: [],
      expect: { test: "t.test.ts::x", kind: "AssertionError", messageMatches: "Expected:\\s+10" },
    });
    expect(v).toMatchObject({ verdict: "fails_correctly", confidence: "high" });
    expect(v.reason).toContain("expect hint");
  });
  test("an expect hint with only kind or only messageMatches matches and yields high confidence", () => {
    expect(
      verdict({
        before: failed("AssertionError", "Expected: 10"),
        expect: { test: "x", kind: "AssertionError" },
      }),
    ).toMatchObject({ verdict: "fails_correctly", confidence: "high" });
    expect(
      verdict({
        before: failed("RangeError", "negative amount"),
        expect: { test: "x", messageMatches: "negative amount" },
      }),
    ).toMatchObject({ verdict: "fails_correctly", confidence: "high" });
  });
  test("an expect hint mismatching kind or messageMatches yields fails_wrong_reason", () => {
    expect(
      verdict({
        before: failed("AssertionError", "Expected: 10\nReceived: 40"),
        reaches: ["src/refund.ts"],
        expect: { test: "t.test.ts::x", kind: "AssertionError", messageMatches: "Expected: 99" },
      }),
    ).toMatchObject({ verdict: "fails_wrong_reason", confidence: "high" });
    expect(
      verdict({
        before: failed("TypeError", "Expected: 10"),
        expect: { test: "t.test.ts::x", kind: "AssertionError", messageMatches: "Expected: 10" },
      }),
    ).toMatchObject({ verdict: "fails_wrong_reason", confidence: "high" });
  });
  test("an expect hint with invalid regex falls back to literal substring matching", () => {
    expect(
      verdict({
        before: failed("AssertionError", "expect(received).toBe(expected)"),
        expect: { test: "x", messageMatches: "expect(received" },
      }),
    ).toMatchObject({ verdict: "fails_correctly", confidence: "high" });
  });
  test("an expect hint with neither kind nor messageMatches falls through to default signals", () => {
    expect(
      verdict({
        before: failed("AssertionError", "Expected: 10"),
        reaches: ["src/refund.ts"],
        expect: { test: "x" },
      }),
    ).toMatchObject({ verdict: "fails_correctly", confidence: "medium" });
  });
  test("findExpectHint matches by exact id, exact name, or leaf name, preferring exact and later hints", () => {
    const deep = { id: "test/a.test.ts::outer > inner > deep", file: "test/a.test.ts", name: "outer > inner > deep", status: "passed" as const };
    const hints = [
      { test: "deep", messageMatches: "leaf" },
      { test: "outer > inner > deep", messageMatches: "full-name" },
      { test: "test/a.test.ts::outer > inner > deep", messageMatches: "exact-id" },
    ];
    expect(findExpectHint(deep, hints)?.messageMatches).toBe("exact-id");
    expect(findExpectHint(deep, hints.slice(0, 2))?.messageMatches).toBe("full-name");
    expect(findExpectHint(deep, hints.slice(0, 1))?.messageMatches).toBe("leaf");
    expect(findExpectHint(deep, [{ test: "other", messageMatches: "x" }])).toBeUndefined();
    // Later hint of the same specificity wins.
    expect(
      findExpectHint(deep, [
        { test: "deep", messageMatches: "first" },
        { test: "deep", messageMatches: "second" },
      ])?.messageMatches,
    ).toBe("second");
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

  test("run_test expect hint raises matching failures to high confidence and marks mismatches fails_wrong_reason", async () => {
    const { workspaceId } = await uploadGreen();
    await post("/v0/modify_test", {
      workspaceId,
      files: { "src/refund.ts": FIXED, "test/cap.test.ts": NEW_TEST },
    });

    // Matching hint yields fails_correctly with confidence: high.
    const matched = await post("/v0/run_test", {
      workspaceId,
      mode: "affected",
      expect: [
        {
          test: "test/cap.test.ts::caps the refund at the total",
          kind: "AssertionError",
          messageMatches: "Expected: 10",
        },
      ],
    });
    expect(matched.ok).toBe(true);
    const capMatched = matched.failBefore.tests.find(
      (t: any) => t.id === "test/cap.test.ts::caps the refund at the total",
    );
    expect(capMatched).toMatchObject({ verdict: "fails_correctly", confidence: "high" });

    // Mismatched hint on the same memoized before-side result yields fails_wrong_reason.
    const mismatched = await post("/v0/run_test", {
      workspaceId,
      expect: [
        {
          test: "caps the refund at the total",
          kind: "AssertionError",
          messageMatches: "Expected: 999",
        },
      ],
    });
    expect(mismatched.ok).toBe(true);
    const capMismatched = mismatched.failBefore.tests.find(
      (t: any) => t.id === "test/cap.test.ts::caps the refund at the total",
    );
    expect(capMismatched).toMatchObject({ verdict: "fails_wrong_reason", confidence: "high" });
  });

  test("modify_test expect hint is remembered across edits and overridden by run_test expect", async () => {
    const { workspaceId } = await uploadGreen();
    // Add the test with an expect hint, then fix source in a follow-up edit without repeating expect.
    await post("/v0/modify_test", {
      workspaceId,
      files: { "test/cap.test.ts": NEW_TEST },
      expect: [
        {
          test: "test/cap.test.ts::caps the refund at the total",
          kind: "AssertionError",
          messageMatches: "Expected: 10",
        },
      ],
    });
    await post("/v0/modify_test", {
      workspaceId,
      files: { "src/refund.ts": FIXED },
    });

    const fromModify = await post("/v0/run_test", { workspaceId, mode: "affected" });
    expect(fromModify.ok).toBe(true);
    expect(
      fromModify.failBefore.tests.find((t: any) => t.id === "test/cap.test.ts::caps the refund at the total"),
    ).toMatchObject({ verdict: "fails_correctly", confidence: "high" });

    // Passing expect on run_test overrides the hint stored by modify_test.
    const overridden = await post("/v0/run_test", {
      workspaceId,
      expect: [
        {
          test: "test/cap.test.ts::caps the refund at the total",
          kind: "TypeError",
          messageMatches: "Expected: 10",
        },
      ],
    });
    expect(overridden.ok).toBe(true);
    expect(
      overridden.failBefore.tests.find((t: any) => t.id === "test/cap.test.ts::caps the refund at the total"),
    ).toMatchObject({ verdict: "fails_wrong_reason", confidence: "high" });
  });
});
