import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-send-code-diff-"));
const web = makeWebHandler({ dataDir });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
});
const request = (path: string, body: unknown) =>
  web.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const post = async (path: string, body: unknown) => (await (await request(path, body)).json()) as any;

const files = {
  "package.json": "{}",
  "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
  "src/mul.ts": "export const mul = (a: number, b: number) => a * b;\n",
  "test/add.test.ts": `import { expect, test } from "bun:test";\nimport { add } from "../src/add.ts";\ntest("add", () => expect(add(2, 3)).toBe(5));\n`,
  "test/mul.test.ts": `import { expect, test } from "bun:test";\nimport { mul } from "../src/mul.ts";\ntest("mul", () => expect(mul(2, 3)).toBe(6));\n`,
};

/** A one-line unified diff, as `git diff` writes it. */
const diffOf = (path: string, from: string, to: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const addLine = "export const add = (a: number, b: number) => a + b;";
const brokenAdd = diffOf("src/add.ts", addLine, "export const add = (a: number, b: number) => a - b;");

const greenWorkspace = async () => {
  const { workspaceId, revisionId } = await post("/v0/upload_test", { files, runner: "bun" });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  return { workspaceId: workspaceId as string, revisionId: revisionId as string };
};

test("a diff runs only the tests that depend on what it changed, and reports the failure", async () => {
  const { workspaceId, revisionId } = await greenWorkspace();

  const res = await post("/v0/send_code_diff", { workspaceId, diff: brokenAdd });
  expect(res.parentRevisionId).toBe(revisionId);
  expect(res.revisionId).not.toBe(revisionId);
  expect(res.changedFiles).toEqual(["src/add.ts"]);
  expect(res.ok).toBe(false);
  expect(res.run.ok).toBe(false);
  expect(res.run.mode).toBe("affected");
  expect(res.run.revisionId).toBe(res.revisionId);
  expect([res.run.totalTestsSelected, res.run.totalTestsInRepo]).toEqual([1, 2]);
  expect(res.run.shards.flatMap((s: any) => s.files)).toEqual(["test/add.test.ts"]);
  expect(res.run.failed).toBe(1);
});

test("a fix after a failure is tested against everything changed since the last green run", async () => {
  const { workspaceId } = await greenWorkspace();
  await post("/v0/send_code_diff", { workspaceId, diff: brokenAdd });

  // Undo add and break mul: both tests must run, since neither change was proven green.
  const fix = [
    diffOf("src/add.ts", "export const add = (a: number, b: number) => a - b;", addLine),
    diffOf("src/mul.ts", "export const mul = (a: number, b: number) => a * b;", "export const mul = (a: number, b: number) => a * b + 0;"),
  ].join("");
  const res = await post("/v0/send_code_diff", { workspaceId, diff: fix });
  expect(res.changedFiles.toSorted()).toEqual(["src/add.ts", "src/mul.ts"]);
  expect([res.ok, res.run.passed, res.run.totalTestsSelected]).toEqual([true, 2, 2]);

  // That run was green, so an unrelated diff now selects nothing outside its own reach.
  const testOnly = diffOf(
    "test/mul.test.ts",
    `test("mul", () => expect(mul(2, 3)).toBe(6));`,
    `test("mul", () => expect(mul(3, 3)).toBe(9));`,
  ).replace("@@ -1 +1 @@", "@@ -3 +3 @@");
  const next = await post("/v0/send_code_diff", { workspaceId, diff: testOnly });
  expect([next.ok, next.run.totalTestsSelected]).toEqual([true, 1]);
});

test("mode all runs the whole suite, and baseRevisionId picks what the diff applies onto", async () => {
  const { workspaceId, revisionId } = await greenWorkspace();
  await post("/v0/send_code_diff", { workspaceId, diff: brokenAdd });

  // Applied onto the original upload again, so it does not conflict with the first diff.
  const res = await post("/v0/send_code_diff", {
    workspaceId,
    diff: brokenAdd,
    baseRevisionId: revisionId,
    mode: "all",
  });
  expect(res.parentRevisionId).toBe(revisionId);
  expect([res.ok, res.run.mode, res.run.totalTestsSelected, res.run.failed]).toEqual([false, "all", 2, 1]);
});

test("rejects empty, unappliable and unsafe diffs, and unknown workspaces", async () => {
  const { workspaceId } = await greenWorkspace();
  expect((await request("/v0/send_code_diff", { workspaceId, diff: "  \n" })).status).toBe(400);
  expect((await request("/v0/send_code_diff", { workspaceId })).status).toBe(400);
  expect(
    (await request("/v0/send_code_diff", { workspaceId, diff: diffOf("src/add.ts", "not there", "x") })).status,
  ).toBe(400);
  expect(
    (await request("/v0/send_code_diff", { workspaceId, diff: diffOf("../escape.ts", "a", "b") })).status,
  ).toBe(400);
  expect((await request("/v0/send_code_diff", { workspaceId, diff: brokenAdd, mode: "files" })).status).toBe(400);
  expect((await request("/v0/send_code_diff", { workspaceId: "ws_missing", diff: brokenAdd })).status).toBe(404);
});

test("MCP send_code_diff applies the diff and returns the run", async () => {
  const { workspaceId } = await greenWorkspace();
  const rpc = async (id: number, method: string, params?: unknown) =>
    (await post("/mcp", { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })).result;

  const tool = (await rpc(1, "tools/list")).tools.find((t: any) => t.name === "send_code_diff");
  expect(tool.inputSchema.required).toEqual(["workspaceId", "diff"]);

  const res = await rpc(2, "tools/call", {
    name: "send_code_diff",
    arguments: { workspaceId, diff: brokenAdd },
  });
  expect([res.structuredContent.ok, res.structuredContent.run.failed]).toEqual([false, 1]);

  const bad = await rpc(3, "tools/call", {
    name: "send_code_diff",
    arguments: { workspaceId, diff: diffOf("src/add.ts", "not there", "x") },
  });
  expect(bad.isError).toBe(true);
});

test("integrity is included whenever a diff touches test or test-config files, and omitted for source-only diffs", async () => {
  const { workspaceId, revisionId } = await greenWorkspace();

  // Source-only diff: no integrity block.
  const srcOnly = await post("/v0/send_code_diff", { workspaceId, diff: brokenAdd });
  expect(srcOnly.integrity).toBeUndefined();

  // Diff that touches a test file without weakening it: integrity is present with empty notes.
  const cleanTestDiff = diffOf(
    "test/mul.test.ts",
    `test("mul", () => expect(mul(2, 3)).toBe(6));`,
    `test("mul", () => { expect(mul(2, 3)).toBe(6); expect(mul(3, 3)).toBe(9); });`,
  ).replace("@@ -1 +1 @@", "@@ -3 +3 @@");
  const cleanTest = await post("/v0/send_code_diff", {
    workspaceId,
    baseRevisionId: revisionId,
    diff: cleanTestDiff,
  });
  expect(cleanTest.ok).toBe(true);
  expect(cleanTest.integrity).toEqual({
    baseRevisionId: revisionId,
    notes: [],
  });

  // Diff that touches a test-config file: integrity is present with empty notes.
  const configDiff =
    `diff --git a/bunfig.toml b/bunfig.toml\nnew file mode 100644\n--- /dev/null\n+++ b/bunfig.toml\n@@ -0,0 +1,2 @@\n+[test]\n+timeout = 5000\n`;
  const configRes = await post("/v0/send_code_diff", {
    workspaceId,
    baseRevisionId: cleanTest.revisionId,
    diff: configDiff,
  });
  expect(configRes.ok).toBe(true);
  expect(configRes.integrity).toEqual({
    baseRevisionId: cleanTest.revisionId,
    notes: [],
  });

  // Diff that weakens a test (disables it): integrity is present with the finding, advisory only.
  const weakenDiff = diffOf(
    "test/add.test.ts",
    `test("add", () => expect(add(2, 3)).toBe(5));`,
    `test.skip("add", () => expect(add(2, 3)).toBe(5));`,
  ).replace("@@ -1 +1 @@", "@@ -3 +3 @@");
  const weakened = await post("/v0/send_code_diff", {
    workspaceId,
    baseRevisionId: configRes.revisionId,
    diff: weakenDiff,
  });
  expect(weakened.integrity).toEqual({
    baseRevisionId: configRes.revisionId,
    notes: [
      {
        code: "tests_disabled",
        pattern: "D",
        file: "test/add.test.ts",
        before: 0,
        after: 1,
        message: expect.stringContaining("test/add.test.ts"),
      },
    ],
  });

  // Diff that weakens a test by dropping an assertion while staying green: ok remains true (advisory).
  const dropAssertionDiff = diffOf(
    "test/mul.test.ts",
    `test("mul", () => { expect(mul(2, 3)).toBe(6); expect(mul(3, 3)).toBe(9); });`,
    `test("mul", () => { expect(mul(2, 3)).toBe(6); });`,
  ).replace("@@ -1 +1 @@", "@@ -3 +3 @@");
  const dropped = await post("/v0/send_code_diff", {
    workspaceId,
    baseRevisionId: cleanTest.revisionId,
    diff: dropAssertionDiff,
  });
  expect(dropped.ok).toBe(true);
  expect(dropped.integrity).toEqual({
    baseRevisionId: cleanTest.revisionId,
    notes: [
      {
        code: "assertions_dropped",
        pattern: "A",
        file: "test/mul.test.ts",
        before: 2,
        after: 1,
        message: expect.stringContaining("test/mul.test.ts"),
      },
    ],
  });
});
