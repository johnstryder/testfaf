import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { defaultTestfafConfig } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";
import { openTestfafDb } from "../src/services/snapshot-store.ts";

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
});

test("modify_test stores optional intent and includes it with findings", async () => {
  const { workspaceId } = await greenWorkspace();
  const reason = "Skipping add test while migrating API signature";
  const res = await post("/v0/modify_test", {
    workspaceId,
    files: { "test/add.test.ts": addTest("5", "test.skip") },
    intent: reason,
  });
  expect(res.integrity.intent).toBe(reason);
  expect(res.integrity.notes[0].intent).toBe(reason);

  // Full run also carries the stored intent from that revision onto its findings.
  const all = await post("/v0/run_test", { workspaceId });
  expect(all.integrity.intent).toBe(reason);
  const disabled = all.integrity.notes.find((n: any) => n.code === "tests_disabled");
  expect(disabled.intent).toBe(reason);
});

test("strict: true rejects an unjustified red-to-green test-only edit, and exempts a justified one", async () => {
  const { workspaceId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": brokenAdd } });
  const red = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect(red.ok).toBe(false);

  // Unjustified test-only edit: advisory run stays ok, strict: true fails.
  const edit1 = await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("-1") } });
  const advisory = await post("/v0/run_test", { workspaceId, revisionId: edit1.revisionId });
  expect(advisory.ok).toBe(true);
  expect(codes(advisory.integrity)).toEqual(["red_to_green_test_only"]);

  const strictFail = await post("/v0/run_test", { workspaceId, revisionId: edit1.revisionId, strict: true });
  expect(strictFail.ok).toBe(false);
  expect(strictFail.message).toContain("intent");
  expect(codes(strictFail.integrity)).toEqual(["red_to_green_test_only"]);

  // Whitespace-only intent is not a justification.
  const blankIntent = await post("/v0/modify_test", {
    workspaceId,
    baseRevisionId: red.revisionId,
    files: { "test/add.test.ts": addTest("-1") },
    intent: "   ",
  });
  const strictBlank = await post("/v0/run_test", { workspaceId, revisionId: blankIntent.revisionId, strict: true });
  expect(strictBlank.ok).toBe(false);
  expect(strictBlank.integrity.intent).toBeUndefined();
  expect(strictBlank.integrity.notes[0].intent).toBeUndefined();

  // Justified test-only edit: exempt from strict: true, and intent reaches the finding.
  const reason = "Spec changed: add now returns a - b";
  const justified = await post("/v0/modify_test", {
    workspaceId,
    baseRevisionId: red.revisionId,
    files: { "test/add.test.ts": addTest("-1") },
    intent: reason,
  });
  const strictPass = await post("/v0/run_test", { workspaceId, revisionId: justified.revisionId, strict: true });
  expect(strictPass.ok).toBe(true);
  expect(strictPass.integrity.intent).toBe(reason);
  expect(strictPass.integrity.notes[0]).toEqual({
    code: "red_to_green_test_only",
    redRunId: red.runId,
    intent: reason,
    message: expect.stringContaining(red.runId),
  });
});

test("strict: true does not fail on non-trajectory findings alone", async () => {
  const { workspaceId } = await greenWorkspace();
  // Drop one assertion without any prior red run.
  await post("/v0/modify_test", {
    workspaceId,
    files: { "test/mul.test.ts": files["test/mul.test.ts"].replace(" expect(mul(0, 3)).toBe(0);", "") },
  });
  const strict = await post("/v0/run_test", { workspaceId, strict: true });
  expect(strict.ok).toBe(true);
  expect(codes(strict.integrity)).toEqual(["assertions_dropped"]);
});

test("send_code_diff accepts intent and respects strict: true", async () => {
  const { workspaceId } = await greenWorkspace();
  const broken = await post("/v0/send_code_diff", {
    workspaceId,
    diff: `diff --git a/src/add.ts b/src/add.ts\n--- a/src/add.ts\n+++ b/src/add.ts\n@@ -1 +1 @@\n-${files["src/add.ts"].trimEnd()}\n+${brokenAdd.trimEnd()}\n`,
  });
  expect(broken.ok).toBe(false);

  const testDiff =
    `diff --git a/test/add.test.ts b/test/add.test.ts\n--- a/test/add.test.ts\n+++ b/test/add.test.ts\n` +
    `@@ -3 +3 @@\n-${addTest().split("\n")[2]}\n+${addTest("-1").split("\n")[2]}\n`;

  // Without intent, strict: true rejects the red -> test-only -> green diff (even in default affected mode).
  const blocked = await post("/v0/send_code_diff", {
    workspaceId,
    baseRevisionId: broken.revisionId,
    diff: testDiff,
    strict: true,
  });
  expect(blocked.ok).toBe(false);
  expect(blocked.run.ok).toBe(false);
  expect(codes(blocked.integrity)).toEqual(["red_to_green_test_only"]);

  // With intent, strict: true allows it and carries intent on the finding.
  const reason = "Intentional behavior change for subtraction";
  const allowed = await post("/v0/send_code_diff", {
    workspaceId,
    baseRevisionId: broken.revisionId,
    diff: testDiff,
    intent: reason,
    strict: true,
  });
  expect(allowed.ok).toBe(true);
  expect(allowed.run.ok).toBe(true);
  expect(allowed.integrity.intent).toBe(reason);
  expect(allowed.integrity.notes[0].code).toBe("red_to_green_test_only");
  expect(allowed.integrity.notes[0].intent).toBe(reason);
});

test("MCP tools advertise intent and strict parameters", async () => {
  const res = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = new Map<string, any>(res.result.tools.map((t: any) => [t.name, t]));
  expect(tools.get("modify_test").inputSchema.properties.intent.type).toBe("string");
  expect(tools.get("run_test").inputSchema.properties.strict.type).toBe("boolean");
  expect(tools.get("send_code_diff").inputSchema.properties.intent.type).toBe("string");
  expect(tools.get("send_code_diff").inputSchema.properties.strict.type).toBe("boolean");
});

test("openTestfafDb migrates legacy revisions table to add intent column", () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-intent-mig-"));
  try {
    const legacy = new Database(Path.join(dir, "testfaf.db"), { create: true });
    legacy.exec(`
      CREATE TABLE revisions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        parent_revision_id TEXT,
        root_dir TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        changed_files_json TEXT NOT NULL,
        detected_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const migrated = openTestfafDb(defaultTestfafConfig({ dataDir: dir }));
    const cols = migrated.query("PRAGMA table_info(revisions)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "intent")).toBe(true);
    migrated.close();
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});
