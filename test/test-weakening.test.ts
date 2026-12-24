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
const get = (path: string, headers?: Record<string, string>) =>
  web.handler(new Request(`http://localhost${path}`, { method: "GET", ...(headers ? { headers } : {}) }));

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

test("GET /v0/workspaces/:id/test-changes returns ranked findings with hunks, trajectory and every finding as JSON", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  // 1) Drop an assertion in mul.test.ts (outside any red->green trajectory).
  const dropRev = await post("/v0/modify_test", {
    workspaceId,
    files: { "test/mul.test.ts": files["test/mul.test.ts"].replace(" expect(mul(0, 3)).toBe(0);", "") },
  });
  // 2) Break src/add.ts, run red, then weaken test/add.test.ts to turn green (trajectory).
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": brokenAdd } });
  const red = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect(red.ok).toBe(false);
  const weakRev = await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("-1") } });
  const green = await post("/v0/run_test", { workspaceId, mode: "all" });
  expect(green.ok).toBe(true);
  // 3) Also do a filtered run so gate_narrowed (lowest score) is present and must not be hidden.
  await post("/v0/run_test", { workspaceId, mode: "all", filter: "add" });

  // Empty ?from=&to= defaults to root -> latest.
  const res = await get(`/v0/workspaces/${workspaceId}/test-changes?from=&to=`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  const body = (await res.json()) as any;
  expect(body.workspaceId).toBe(workspaceId);
  expect(body.fromRevisionId).toBe(rootId);
  expect(body.toRevisionId).toBe(weakRev.revisionId);
  expect(body.trajectory).toMatchObject({
    redRunId: red.runId,
    greenRevisionId: weakRev.revisionId,
    testOnlyRevisions: [weakRev.revisionId],
    files: ["test/add.test.ts"],
  });

  // Ranked: trajectory first, then assertions_dropped, then gate_narrowed (every finding listed).
  expect(body.findings.map((f: any) => f.code)).toEqual([
    "red_to_green_test_only",
    "assertions_dropped",
    "gate_narrowed",
  ]);
  expect(body.findings.map((f: any) => f.rank)).toEqual([1, 2, 3]);
  // Trajectory finding carries the before/after hunk of test/add.test.ts.
  expect(body.findings[0].hunks[0].file).toBe("test/add.test.ts");
  expect(body.findings[0].hunks[0].lines).toContain('-test("add", () => expect(add(2, 3)).toBe(5));');
  expect(body.findings[0].hunks[0].lines).toContain('+test("add", () => expect(add(2, 3)).toBe(-1));');
  // Non-trajectory finding carries the before/after hunk of test/mul.test.ts.
  expect(body.findings[1].hunks[0].file).toBe("test/mul.test.ts");

  // Explicit ?from=&to= range scopes the report to that slice.
  const scoped = await get(`/v0/workspaces/${workspaceId}/test-changes?from=${rootId}&to=${dropRev.revisionId}`);
  expect(scoped.status).toBe(200);
  const scopedBody = (await scoped.json()) as any;
  expect(scopedBody.fromRevisionId).toBe(rootId);
  expect(scopedBody.toRevisionId).toBe(dropRev.revisionId);
  expect(scopedBody.trajectory).toBeUndefined();
  expect(scopedBody.findings.map((f: any) => f.code)).toEqual(["assertions_dropped"]);
});

test("GET /v0/workspaces/:id/test-changes returns Markdown for Accept: text/markdown or ?format=md", async () => {
  const { workspaceId, rootId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "src/add.ts": brokenAdd } });
  const red = await post("/v0/run_test", { workspaceId, mode: "affected" });
  const weak = await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("-1") } });
  await post("/v0/run_test", { workspaceId, mode: "all" });

  const viaHeader = await get(`/v0/workspaces/${workspaceId}/test-changes`, { Accept: "text/markdown" });
  expect(viaHeader.status).toBe(200);
  expect(viaHeader.headers.get("content-type")).toContain("text/markdown");
  const md1 = await viaHeader.text();
  expect(md1).toContain(`## Test changes (\`${rootId}\` → \`${weak.revisionId}\`)`);
  expect(md1).toContain(red.runId);
  expect(md1).toContain("```diff");
  expect(md1).toContain('-test("add", () => expect(add(2, 3)).toBe(5));');
  expect(md1).toContain('+test("add", () => expect(add(2, 3)).toBe(-1));');

  const viaQuery = await get(`/v0/workspaces/${workspaceId}/test-changes?format=md`);
  expect(viaQuery.status).toBe(200);
  expect(viaQuery.headers.get("content-type")).toContain("text/markdown");
  expect(await viaQuery.text()).toBe(md1);

  // Explicit ?format=json overrides Accept: text/markdown.
  const viaJsonQuery = await get(`/v0/workspaces/${workspaceId}/test-changes?format=json`, { Accept: "text/markdown" });
  expect(viaJsonQuery.status).toBe(200);
  expect(viaJsonQuery.headers.get("content-type")).toContain("application/json");
});

test("GET /v0/workspaces/:id/test-changes handles clean workspaces and 404s", async () => {
  const { workspaceId } = await greenWorkspace();
  const cleanJson = await get(`/v0/workspaces/${workspaceId}/test-changes`);
  expect(cleanJson.status).toBe(200);
  expect(((await cleanJson.json()) as any).findings).toEqual([]);

  const cleanMd = await get(`/v0/workspaces/${workspaceId}/test-changes?format=md`);
  expect(cleanMd.status).toBe(200);
  expect(await cleanMd.text()).toContain("No test-weakening findings");

  expect((await get("/v0/workspaces/ws_does_not_exist/test-changes")).status).toBe(404);
  expect((await get(`/v0/workspaces/${workspaceId}/test-changes?from=rev_missing`)).status).toBe(404);
  expect((await get(`/v0/workspaces/${workspaceId}/test-changes?to=rev_missing`)).status).toBe(404);
});

test("GET /v0/workspaces/:id/test-changes includes deleted file hunks, count deltas and mode:files gate narrowing", async () => {
  const { workspaceId } = await greenWorkspace();
  await post("/v0/modify_test", { workspaceId, files: { "test/add.test.ts": addTest("5", "test.skip") } });
  await post("/v0/modify_test", { workspaceId, deletePaths: ["test/mul.test.ts"] });
  await post("/v0/run_test", { workspaceId, mode: "all" });
  await post("/v0/run_test", { workspaceId, mode: "files", files: ["test/add.test.ts"] });

  const res = await get(`/v0/workspaces/${workspaceId}/test-changes`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  expect(body.findings.map((f: any) => f.code)).toEqual([
    "test_file_deleted",
    "tests_disabled",
    "fewer_ran",
    "more_skipped",
    "gate_narrowed",
  ]);
  const delFinding = body.findings.find((f: any) => f.code === "test_file_deleted");
  expect(delFinding.hunks).toHaveLength(1);
  expect(delFinding.hunks[0].newLines).toBe(0);
  expect(delFinding.hunks[0].lines.every((l: string) => l.startsWith("-"))).toBe(true);
});
