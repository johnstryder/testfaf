import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-selreport-"));
const web = makeWebHandler({ dataDir });
let answer = "ok";
const app = Bun.serve({ port: 0, fetch: () => new Response(answer) });

afterAll(async () => {
  app.stop(true);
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

const get = async (path: string) => {
  const res = await web.handler(new Request(`http://localhost${path}`));
  return { status: res.status, body: (await res.json()) as any };
};

const mcpCall = async (name: string, args: unknown) => {
  const res = await web.handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  return (await res.json()) as any;
};

test("selection_report returns per-suite coverage, skipped tests with reasons, and escaped regressions", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/a.ts": "export const val = 1;\n",
      "a.test.ts": `import { expect, test } from "bun:test";\nimport { val } from "./src/a";\ntest("a", () => expect(val).toBe(1));\n`,
      "e2e.test.ts": `import { expect, test } from "bun:test";\nconst get = (globalThis as any)["fet" + "ch"];\ntest("app", async () => expect(await (await get("http:/" + "/127.0.0.1:${app.port}")).text()).toBe("ok"));\n`,
    },
  });

  // Initial green run so affected selection has a green parent.
  expect((await post("/v0/run_test", { workspaceId, mode: "all" })).ok).toBe(true);

  // Modify src/a.ts and a.test.ts; affected selection picks a.test.ts and skips e2e.test.ts.
  const { revisionId: rev2 } = await post("/v0/modify_test", {
    workspaceId,
    files: {
      "src/a.ts": "export const val = 2;\n",
      "a.test.ts": `import { expect, test } from "bun:test";\nimport { val } from "./src/a";\ntest("a", () => expect(val).toBe(2));\n`,
    },
  });

  const affected = await post("/v0/run_test", { workspaceId, revisionId: rev2, mode: "affected" });
  expect(affected.ok).toBe(true);

  // Check HTTP GET /v0/workspaces/:workspaceId/selection_report?revisionId=...
  const report1 = await get(`/v0/workspaces/${workspaceId}/selection_report?revisionId=${rev2}`);
  expect(report1.status).toBe(200);
  expect(report1.body.workspaceId).toBe(workspaceId);
  expect(report1.body.revisionId).toBe(rev2);
  expect(report1.body.escaped).toEqual([]);
  expect(report1.body.suites).toHaveLength(1);
  expect(report1.body.suites[0].coverage).toBe("graph");
  expect(report1.body.suites[0].selected).toEqual(["a.test.ts"]);
  expect(report1.body.suites[0].skipped).toEqual([
    { file: "e2e.test.ts", reason: "no import path or selection rule from changed files" },
  ]);

  // Now the external app breaks; mode: "all" fails e2e.test.ts and records it as escaped.
  answer = "broken";
  const full = await post("/v0/run_test", { workspaceId, revisionId: rev2, mode: "all", noCache: true });
  expect(full.ok).toBe(false);

  // Check MCP selection_report (omitting revisionId defaults to latest revision = rev2).
  const mcp = await mcpCall("selection_report", { workspaceId });
  expect(mcp.result.isError).toBeUndefined();
  const parsed = JSON.parse(mcp.result.content[0].text);
  expect(parsed.revisionId).toBe(rev2);
  expect(parsed.escaped).toEqual(["e2e.test.ts"]);
  expect(parsed.suites[0].escaped).toEqual(["e2e.test.ts"]);
  expect(parsed.suites[0].coverage).toBe("full");

  // Unknown workspace returns 404.
  const missing = await get("/v0/workspaces/ws_does_not_exist/selection_report");
  expect(missing.status).toBe(404);
});
