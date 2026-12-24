import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-flake-mcp-"));
const planDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-flake-mcp-plan-"));
const web = makeWebHandler({ dataDir, maxConcurrency: 2 });

afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
  Fs.rmSync(planDir, { recursive: true, force: true });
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

const rpc = async (id: number, method: string, params?: unknown) =>
  (
    (await (
      await web.handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }),
        }),
      )
    ).json()) as { result: any }
  ).result;

const planned = (name: string) => {
  const plan = Path.join(planDir, `${name}.txt`);
  Fs.writeFileSync(plan, "");
  const source = `import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
test("planned", () => {
  const left = readFileSync(${JSON.stringify(plan)}, "utf8");
  writeFileSync(${JSON.stringify(plan)}, left.slice(1));
  expect(left[0] ?? "p").toBe("p");
});
`;
  return {
    source,
    set: (steps: string) => Fs.writeFileSync(plan, steps),
  };
};

const steady = `import { expect, test } from "bun:test";\ntest("steady", () => expect(1).toBe(1));\n`;

test("flake_status returns flake rate, quarantine state and recent flips, and is read-only", async () => {
  const t = planned("status");
  const { workspaceId, repoId } = await post("/v0/upload_test", {
    repo: "acme/flake-status",
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "y.test.ts": steady, "src/a.ts": "export {};\n" },
  });

  // Before any flips or proposals, workspace-wide flake_status is empty.
  const empty = await post("/v0/flake_status", { workspaceId });
  expect(empty).toEqual({ workspaceId, repoId, tests: [] });

  // Querying a specific clean test returns zero rate, state "none", and does not mutate state.
  const clean = await post("/v0/flake_status", { workspaceId, test: "y.test.ts" });
  expect(clean.tests).toEqual([
    {
      test: "y.test.ts",
      runner: "bun",
      flakeRate: 0,
      flips: 0,
      runs: 0,
      quarantineState: "none",
      recentFlips: [],
    },
  ]);
  expect((await post("/v0/flake_status", { workspaceId })).tests).toEqual([]);

  // Run 1: green baseline on root revision.
  t.set("p");
  expect((await post("/v0/run_test", { workspaceId, shards: 2 })).ok).toBe(true);

  // Run 2: edit source, x.test.ts flips fail -> pass.
  const mod = await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 1;\n" } });
  t.set("fp");
  const flakyRun = await post("/v0/run_test", { workspaceId, shards: 2 });
  expect(flakyRun.ok).toBe(false);

  const all = await post("/v0/flake_status", { workspaceId });
  expect(all.tests).toHaveLength(1);
  expect(all.tests[0]).toMatchObject({
    test: "x.test.ts",
    runner: "bun",
    flips: 1,
    runs: 2,
    flakeRate: 0.5,
    quarantineState: "none",
  });
  expect(typeof all.tests[0].lastFlipAt).toBe("string");
  expect(all.tests[0].recentFlips).toHaveLength(1);
  expect(all.tests[0].recentFlips[0]).toMatchObject({
    runId: flakyRun.runId,
    revisionId: mod.revisionId,
    snapshotHash: mod.snapshotHash,
    runner: "bun",
    attempts: ["fail", "pass"],
  });
  expect(typeof all.tests[0].recentFlips[0].flippedAt).toBe("string");

  // Querying with a test-case id (`file::case`) resolves to the file's flake status.
  const byId = await post("/v0/flake_status", { workspaceId, test: "x.test.ts::planned" });
  expect(byId.tests).toHaveLength(1);
  expect(byId.tests[0].test).toBe("x.test.ts");
  expect(byId.tests[0].flips).toBe(1);
});

test("propose_quarantine creates a pending item for an admin and does not change ok", async () => {
  const t = planned("propose");
  const { workspaceId, repoId } = await post("/v0/upload_test", {
    repo: "acme/propose-q",
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "src/a.ts": "export {};\n" },
  });

  const proposed = await post("/v0/propose_quarantine", {
    workspaceId,
    test: "x.test.ts::planned",
    reason: "Flaked twice on identical revision with socket timeout",
  });
  expect(proposed).toMatchObject({
    workspaceId,
    repoId,
    runner: "bun",
    test: "x.test.ts",
    reason: "Flaked twice on identical revision with socket timeout",
    quarantineState: "proposed",
    applied: false,
  });
  expect(proposed.proposalId).toMatch(/^qp_/);
  expect(typeof proposed.createdAt).toBe("string");

  // flake_status reflects the pending proposal.
  const status = await post("/v0/flake_status", { workspaceId, test: "x.test.ts" });
  expect(status.tests[0]).toMatchObject({
    test: "x.test.ts",
    quarantineState: "proposed",
    quarantineReason: "Flaked twice on identical revision with socket timeout",
    proposedAt: proposed.createdAt,
  });

  // Re-proposing updates the pending item in place rather than duplicating it.
  const updated = await post("/v0/propose_quarantine", {
    workspaceId,
    test: "x.test.ts",
    reason: "Updated reason: race condition in timer",
  });
  expect(updated.proposalId).toBe(proposed.proposalId);
  expect(updated.quarantineState).toBe("proposed");
  expect(updated.applied).toBe(false);
  expect((await post("/v0/flake_status", { workspaceId })).tests).toHaveLength(1);
  expect((await post("/v0/flake_status", { workspaceId })).tests[0].quarantineReason).toBe(
    "Updated reason: race condition in timer",
  );

  // Critical invariant: proposing quarantine NEVER changes run_test.ok!
  t.set("fff");
  const failingRun = await post("/v0/run_test", { workspaceId });
  expect(failingRun.ok).toBe(false);
});

test("flake status and pending proposals outlive workspace deletion via repoId", async () => {
  const t = planned("persist");
  const first = await post("/v0/upload_test", {
    repo: "acme/persist-flake",
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "src/a.ts": "export {};\n" },
  });
  t.set("p");
  expect((await post("/v0/run_test", { workspaceId: first.workspaceId })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId: first.workspaceId, files: { "src/a.ts": "export const x = 1;\n" } });
  t.set("fp");
  expect((await post("/v0/run_test", { workspaceId: first.workspaceId })).ok).toBe(false);
  await post("/v0/propose_quarantine", {
    workspaceId: first.workspaceId,
    test: "x.test.ts",
    reason: "Observed flip on rerun",
  });

  await web.handler(new Request(`http://localhost/v0/workspaces/${first.workspaceId}`, { method: "DELETE" }));

  const second = await post("/v0/upload_test", {
    repo: "acme/persist-flake",
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source },
  });
  const status = await post("/v0/flake_status", { workspaceId: second.workspaceId });
  expect(status.tests).toHaveLength(1);
  expect(status.tests[0]).toMatchObject({
    test: "x.test.ts",
    flips: 1,
    quarantineState: "proposed",
    quarantineReason: "Observed flip on rerun",
  });
  expect(status.tests[0].recentFlips).toHaveLength(1);
});

test("HTTP validation returns 404 for unknown workspace and 400 for invalid inputs", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "y.test.ts": steady },
  });

  expect((await request("/v0/flake_status", { workspaceId: "ws_missing" })).status).toBe(404);
  expect((await request("/v0/flake_status", { workspaceId, test: "../escape.test.ts" })).status).toBe(400);

  expect((await request("/v0/propose_quarantine", { workspaceId: "ws_missing", test: "y.test.ts", reason: "flaky" })).status).toBe(404);
  expect((await request("/v0/propose_quarantine", { workspaceId, test: "   ", reason: "flaky" })).status).toBe(400);
  expect((await request("/v0/propose_quarantine", { workspaceId, test: "y.test.ts", reason: "   " })).status).toBe(400);
  expect((await request("/v0/propose_quarantine", { workspaceId, test: "../escape.test.ts", reason: "flaky" })).status).toBe(400);
});

test("MCP exposes flake_status (read-only) and propose_quarantine via tools/list and tools/call", async () => {
  const { tools } = await rpc(1, "tools/list");
  const flakeTool = tools.find((t: any) => t.name === "flake_status");
  const proposeTool = tools.find((t: any) => t.name === "propose_quarantine");
  expect(flakeTool).toBeDefined();
  expect(flakeTool.annotations?.readOnlyHint).toBe(true);
  expect(proposeTool).toBeDefined();

  const up = (
    await rpc(2, "tools/call", {
      name: "upload_test",
      arguments: {
        repo: "acme/mcp-flake",
        runner: "bun",
        files: { "package.json": "{}", "y.test.ts": steady },
      },
    })
  ).structuredContent;

  const proposed = (
    await rpc(3, "tools/call", {
      name: "propose_quarantine",
      arguments: {
        workspaceId: up.workspaceId,
        test: "y.test.ts",
        reason: "Intermittent CI timeout",
      },
    })
  ).structuredContent;
  expect(proposed).toMatchObject({
    workspaceId: up.workspaceId,
    test: "y.test.ts",
    quarantineState: "proposed",
    applied: false,
  });

  const status = (
    await rpc(4, "tools/call", {
      name: "flake_status",
      arguments: { workspaceId: up.workspaceId, test: "y.test.ts" },
    })
  ).structuredContent;
  expect(status.tests[0]).toMatchObject({
    test: "y.test.ts",
    flakeRate: 0,
    quarantineState: "proposed",
    quarantineReason: "Intermittent CI timeout",
    recentFlips: [],
  });
});
