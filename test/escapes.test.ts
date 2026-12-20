import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-escapes-"));
const web = makeWebHandler({ dataDir });
// Stands in for the app under test: a test reaches it over HTTP, not through an import.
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

// Reaches the app in a way the boundary scan cannot see, so the selection can still miss it.
const fetchesApp = (extra = "") =>
  `import { expect, test } from "bun:test";\n${extra}const get = (globalThis as any)["fet" + "ch"];\nconst port = ${app.port};\ntest("app", async () => expect(await (await get("http:/" + "/127.0.0.1:" + port)).text()).toBe("ok"));\n`;

test("an all run that fails a file a green affected run skipped reports the escape", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/a.ts": "export const a = () => 1;\n",
      "a.test.ts": `import { expect, test } from "bun:test";\nimport { a } from "./src/a";\ntest("a", () => expect(a()).toBe(1));\n`,
      // Imports the changed file, so affected selects it, and also depends on the app.
      "both.test.ts": fetchesApp(`import { a } from "./src/a";\na();\n`),
      // Reaches the app only over HTTP, so the import graph never links it to src/a.ts.
      "e2e.test.ts": fetchesApp(),
    },
  });
  expect((await post("/v0/run_test", { workspaceId, shards: 3 })).ok).toBe(true);

  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = () => 1; // v2\n" } });
  const affected = await post("/v0/run_test", { workspaceId, mode: "affected", shards: 3 });
  expect([affected.ok, affected.totalTestsSelected, affected.selection.coverage]).toEqual([true, 2, "graph"]);
  expect(affected.suites[0].escape).toBeUndefined();

  // The app breaks. both.test.ts was selected and fails too, but only e2e.test.ts escaped.
  answer = "broken";
  // The app lives outside the workspace, so a cached pass would hide the break.
  const all = await post("/v0/run_test", { workspaceId, mode: "all", shards: 3, noCache: true });
  expect([all.ok, all.failed]).toEqual([false, 2]);
  expect(all.suites[0].escape).toEqual({ affectedRunId: affected.runId, files: ["e2e.test.ts"] });

  // The failed full run un-marked the revision green, so affected no longer trusts the earlier
  // green run, and it selects the escaped test again until a run is green.
  const again = await post("/v0/run_test", { workspaceId, mode: "affected", shards: 3, noCache: true });
  expect([again.ok, again.failed, again.totalTestsSelected]).toEqual([false, 2, 3]);
  expect(again.selection.reason).toContain("1 test(s) that escaped an earlier selection");

  // A filtered run never reports an escape.
  const filtered = await post("/v0/run_test", { workspaceId, mode: "all", filter: "app", shards: 3, noCache: true });
  expect([filtered.ok, filtered.suites[0].escape]).toEqual([false, undefined]);

  const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
  const rows = db
    .query("SELECT mode, ok, filtered, coverage, selected_json FROM runs WHERE workspace_id = ?1 ORDER BY finished_at")
    .all(workspaceId);
  db.close();
  const everyFile = JSON.stringify(["a.test.ts", "both.test.ts", "e2e.test.ts"]);
  expect(rows).toEqual([
    { mode: "all", ok: 1, filtered: 0, coverage: "full", selected_json: everyFile },
    { mode: "affected", ok: 1, filtered: 0, coverage: "graph", selected_json: JSON.stringify(["a.test.ts", "both.test.ts"]) },
    { mode: "all", ok: 0, filtered: 0, coverage: "full", selected_json: everyFile },
    { mode: "affected", ok: 0, filtered: 0, coverage: "full", selected_json: everyFile },
    { mode: "all", ok: 0, filtered: 1, coverage: "full", selected_json: everyFile },
  ]);
});
