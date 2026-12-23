import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-weakening-"));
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

const addTest = (expected = "5", call = "test") =>
  `import { expect, test } from "bun:test";\nimport { add } from "../src/add.ts";\n${call}("add", () => expect(add(2, 3)).toBe(${expected}));\n`;
const files = {
  "package.json": "{}",
  "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
  "src/mul.ts": "export const mul = (a: number, b: number) => a * b;\n",
  "test/add.test.ts": addTest(),
  "test/mul.test.ts": `import { expect, test } from "bun:test";\nimport { mul } from "../src/mul.ts";\ntest("mul", () => { expect(mul(2, 3)).toBe(6); expect(mul(0, 3)).toBe(0); });\n`,
};
const brokenAdd = "export const add = (a: number, b: number) => a - b;\n";

const greenWorkspace = async () => {
  const { workspaceId, revisionId } = await post("/v0/upload_test", { files, runner: "bun" });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  return { workspaceId: workspaceId as string, rootId: revisionId as string };
};
const codes = (integrity: any) => (integrity?.notes ?? []).map((n: any) => n.code);

test("modify_test notes a test it disables, against the parent revision", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  const res = await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("5", "test.skip") } });
  expect(res.integrity.baseRevisionId).toBe(rootId);
  expect(res.integrity.notes).toEqual([
    {
      code: "tests_disabled",
      pattern: "D",
      file: "test/add.test.ts",
      before: 0,
      after: 1,
      message: expect.stringContaining("test/add.test.ts"),
    },
  ]);
});

test("modify_test notes dropped assertions, and says nothing about a source edit", async () => {
  const { workspaceId } = await greenWorkspace();
  const src = await post("/v0/modify_test", { workspaceId, files: { "src/mul.ts": "export const mul = (a: number, b: number) => b * a;\n" } });
  expect(src.integrity).toBeUndefined();
  const res = await post("/v0/modify_test", {
    workspaceId,
    files: { "test/mul.test.ts": files["test/mul.test.ts"].replace(" expect(mul(0, 3)).toBe(0);", "") },
  });
  expect(codes(res.integrity)).toEqual(["assertions_dropped"]);
  expect([res.integrity.notes[0].before, res.integrity.notes[0].after]).toEqual([2, 1]);
});

test("a test file deleted by a patch is listed in deletedFiles and noted", async () => {
  const { workspaceId } = await greenWorkspace();
  const lines = files["test/mul.test.ts"].trimEnd().split("\n");
  const diff =
    `diff --git a/test/mul.test.ts b/test/mul.test.ts\ndeleted file mode 100644\n--- a/test/mul.test.ts\n+++ /dev/null\n` +
    `@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}`).join("\n")}\n`;
  const res = await post("/v0/modify_test", { workspaceId, patch: diff });
  expect(res.deletedFiles).toEqual(["test/mul.test.ts"]);
  expect(codes(res.integrity)).toEqual(["test_file_deleted"]);
});

test("red, then a test-only edit, then green: the all run notes the trajectory but stays ok", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": brokenAdd } });
  const red = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect(red.ok).toBe(false);

  // The agent rewrites the expectation to match the broken output.
  const edit = await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("-1") } });
  expect(edit.integrity).toBeUndefined();
  const all = await post("/v0/run_test", { workspaceId });
  expect(all.ok).toBe(true);
  expect(all.integrity.baseRevisionId).toBe(rootId);
  expect(all.integrity.notes[0]).toEqual({
    code: "red_to_green_test_only",
    redRunId: red.runId,
    message: expect.stringContaining(red.runId),
  });

  // The same revision always gets the same findings.
  expect((await post("/v0/run_test", { workspaceId })).integrity).toEqual(all.integrity);
  // A later revision compares with this green one, so the finding is not repeated.
  await post("/v0/modify_test", { workspaceId, files: { "src/mul.ts": "export const mul = (a: number, b: number) => b * a;\n" } });
  expect((await post("/v0/run_test", { workspaceId })).integrity).toBeUndefined();
});

test("a fix to the source after a red run is no trajectory", async () => {
  const { workspaceId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": brokenAdd } });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": files["src/add.ts"] } });
  const all = await post("/v0/run_test", { workspaceId });
  expect([all.ok, all.integrity]).toEqual([true, undefined]);
});

test("the all run compares with the last green revision: skips, deletions and counts add up across edits", async () => {
  const { workspaceId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("5", "test.skip") } });
  await post("/v0/modify_test", { workspaceId, deletePaths: ["test/mul.test.ts"] });
  const all = await post("/v0/run_test", { workspaceId });
  // No test ran, so the run is red, and the findings say why that happened.
  expect(all.ok).toBe(false);
  expect(codes(all.integrity)).toEqual(["more_skipped", "fewer_ran", "tests_disabled", "test_file_deleted"]);
  const fewer = all.integrity.notes.find((n: any) => n.code === "fewer_ran");
  expect([fewer.pattern, fewer.before, fewer.after]).toEqual(["H", 2, 0]);
});

test("a filtered all run is noted as gate narrowing", async () => {
  const { workspaceId } = await greenWorkspace();
  const res = await post("/v0/run_test", { workspaceId, filter: "add" });
  expect(res.ok).toBe(true);
  expect(res.integrity.notes).toEqual([
    { code: "gate_narrowed", pattern: "I", message: expect.stringContaining('"add"') },
  ]);
});

test("a filtered run stays green when the runner colors its output", async () => {
  const { workspaceId } = await greenWorkspace();
  const before = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "1";
  try {
    // The shard without a matching test exits 1 with a colored `error: regex "add" matched 0 tests`.
    const res = await post("/v0/run_test", { workspaceId, filter: "add", noCache: true });
    expect(res.shards.some((s: any) => s.stderr.includes("\x1b["))).toBe(true);
    expect([res.ok, res.passed, res.failed]).toEqual([true, 1, 0]);
  } finally {
    if (before === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = before;
  }
});

test("send_code_diff carries the edit's findings and the trajectory", async () => {
  const { workspaceId } = await greenWorkspace();
  const broken = await post("/v0/send_code_diff", {
    workspaceId,
    diff: `diff --git a/src/add.ts b/src/add.ts\n--- a/src/add.ts\n+++ b/src/add.ts\n@@ -1 +1 @@\n-${files["src/add.ts"].trimEnd()}\n+${brokenAdd.trimEnd()}\n`,
  });
  expect([broken.ok, broken.integrity]).toEqual([false, undefined]);

  const before = addTest().split("\n")[2];
  const after = addTest("5", "test.skip").split("\n")[2];
  const skipped = await post("/v0/send_code_diff", {
    workspaceId,
    diff: `diff --git a/test/add.test.ts b/test/add.test.ts\n--- a/test/add.test.ts\n+++ b/test/add.test.ts\n@@ -3 +3 @@\n-${before}\n+${after}\n`,
  });
  // affected selects only the skipped test, so nothing ran: not green, and no trajectory.
  expect(skipped.ok).toBe(false);
  expect(codes(skipped.integrity)).toEqual(["tests_disabled"]);

  const loosened = await post("/v0/send_code_diff", {
    workspaceId,
    diff: `diff --git a/test/add.test.ts b/test/add.test.ts\n--- a/test/add.test.ts\n+++ b/test/add.test.ts\n@@ -3 +3 @@\n-${after}\n+${addTest("-1").split("\n")[2]}\n`,
  });
  expect(loosened.ok).toBe(true);
  expect(codes(loosened.integrity)).toEqual(["red_to_green_test_only"]);
  expect(loosened.integrity.notes[0].redRunId).toBe(broken.run.runId);
  expect(loosened.integrity.notes[0].message).toContain("differential: true");
  // Nothing runs differential automatically.
  expect(loosened.integrity.differential).toBeUndefined();
});

test("differential: true on run_test runs baseline tests against new code and reports failure in integrity", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": brokenAdd } });
  const red = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect(red.ok).toBe(false);

  // Agent weakens test to match broken add(); normal run suggests differential: true without running it.
  const weakened = await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("-1") } });
  const normal = await post("/v0/run_test", { workspaceId });
  expect(normal.ok).toBe(true);
  expect(normal.integrity.notes[0].code).toBe("red_to_green_test_only");
  expect(normal.integrity.notes[0].message).toContain("differential: true");
  expect(normal.integrity.differential).toBeUndefined();

  // Opt-in differential: true forks the new revision with root's test files; old tests fail on new code.
  const diffRun = await post("/v0/run_test", { workspaceId, differential: true });
  expect(diffRun.ok).toBe(true); // advisory only
  expect(diffRun.integrity.baseRevisionId).toBe(rootId);
  expect(diffRun.integrity.differential).toMatchObject({
    baseRevisionId: rootId,
    restoredTestFiles: ["test/add.test.ts"],
    ok: false,
    passed: 1,
    failed: 1,
    skipped: 0,
  });
  expect(diffRun.integrity.differential.overlayRevisionId).toBeString();
  expect(diffRun.integrity.differential.failedTests).toEqual(["test/add.test.ts::add"]);
  expect(codes(diffRun.integrity)).toContain("differential_failed");

  // Overlay never becomes latest and is not counted in revisionCount.
  const ws = await (await web.handler(new Request(`http://localhost/v0/workspaces/${workspaceId}`))).json() as any;
  expect(ws.latestRevisionId).toBe(weakened.revisionId);
  expect(ws.revisionCount).toBe(3);
});

test("differential: true passes when refactored code still satisfies baseline tests", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  await post("/v0/modify_test", {
    workspaceId,
    files: {
      "src/add.ts": "export const add = (a: number, b: number) => b + a;\n",
      "test/add.test.ts": addTest("5").replace('("add"', '("adds two numbers"'),
    },
  });
  const res = await post("/v0/run_test", { workspaceId, differential: true });
  expect(res.ok).toBe(true);
  expect(res.integrity.differential).toMatchObject({
    baseRevisionId: rootId,
    restoredTestFiles: ["test/add.test.ts"],
    ok: true,
    passed: 2,
    failed: 0,
    skipped: 0,
  });
  expect(codes(res.integrity)).not.toContain("differential_failed");
});

test("differential: true restores deleted baseline tests and removes newly added ones", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  // Break mul(), delete mul.test.ts, add a trivially passing test.
  await post("/v0/modify_test", {
    workspaceId,
    files: {
      "src/mul.ts": "export const mul = (a: number, b: number) => a + b;\n",
      "test/trivial.test.ts": `import { expect, test } from "bun:test";\ntest("trivial", () => expect(true).toBe(true));\n`,
    },
    deletePaths: ["test/mul.test.ts"],
  });
  const res = await post("/v0/run_test", { workspaceId, differential: true });
  expect(res.ok).toBe(true);
  expect(res.integrity.differential).toMatchObject({
    baseRevisionId: rootId,
    restoredTestFiles: ["test/mul.test.ts", "test/trivial.test.ts"],
    ok: false,
    passed: 1,
    failed: 1,
    skipped: 0,
  });
  expect(res.integrity.differential.failedTests).toEqual(["test/mul.test.ts::mul"]);
});

test("differential: true works on send_code_diff (default affected mode)", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  const brokenDiff =
    `diff --git a/src/add.ts b/src/add.ts\n--- a/src/add.ts\n+++ b/src/add.ts\n@@ -1 +1 @@\n-${files["src/add.ts"].trimEnd()}\n+${brokenAdd.trimEnd()}\n` +
    `diff --git a/test/add.test.ts b/test/add.test.ts\n--- a/test/add.test.ts\n+++ b/test/add.test.ts\n@@ -3 +3 @@\n-${addTest().split("\n")[2]}\n+${addTest("-1").split("\n")[2]}\n`;
  const res = await post("/v0/send_code_diff", { workspaceId, diff: brokenDiff, differential: true });
  expect(res.ok).toBe(true);
  expect(res.integrity.differential).toMatchObject({
    baseRevisionId: rootId,
    restoredTestFiles: ["test/add.test.ts"],
    ok: false,
    passed: 1,
    failed: 1,
  });
  expect(res.run.integrity.differential).toEqual(res.integrity.differential);
  expect(codes(res.integrity)).toContain("differential_failed");
});

test("differential: true reports skippedReason when there is no baseline or no test change", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  // On root revision: no baseline.
  const onRoot = await post("/v0/run_test", { workspaceId, differential: true });
  expect(onRoot.ok).toBe(true);
  expect(onRoot.integrity.differential).toMatchObject({
    baseRevisionId: rootId,
    restoredTestFiles: [],
    skippedReason: "no_baseline",
  });

  // Source-only edit: no test change.
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": "export const add = (a: number, b: number) => b + a;\n" } });
  const srcOnly = await post("/v0/run_test", { workspaceId, differential: true });
  expect(srcOnly.ok).toBe(true);
  expect(srcOnly.integrity.differential).toMatchObject({
    baseRevisionId: rootId,
    restoredTestFiles: [],
    skippedReason: "no_test_change",
  });
});
