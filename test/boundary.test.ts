import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-boundary-"));
const web = makeWebHandler({ dataDir });
// Stands in for an app the tests reach over HTTP. Its version lives outside the workspace.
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

const upload = async () =>
  (
    await post("/v0/upload_test", {
      runner: "bun",
      files: {
        "package.json": "{}",
        "src/a.ts": "export const a = () => 1;\n",
        "a.test.ts": `import { expect, test } from "bun:test";\nimport { a } from "./src/a";\ntest("a", () => expect(a()).toBe(1));\n`,
        "e2e.test.ts": `import { expect, test } from "bun:test";\ntest("app", async () => expect(await (await fetch("http://127.0.0.1:${app.port}/")).text()).toBe("ok"));\n`,
      },
    })
  ).workspaceId as string;

test("affected runs a test that reaches the change over HTTP, though another test imports the changed file", async () => {
  answer = "ok";
  const workspaceId = await upload();
  expect((await post("/v0/run_test", { workspaceId, shards: 2 })).ok).toBe(true);

  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = () => 1; // v2\n" } });
  answer = "broken";
  const affected = await post("/v0/run_test", { workspaceId, mode: "affected", shards: 2 });
  expect([affected.ok, affected.failed, affected.totalTestsSelected, affected.selection.coverage]).toEqual([false, 1, 2, "full"]);
  expect(affected.selection.reason).toContain("1 boundary test");

  // A change to a test alone does not reach the app, so the boundary test is not run for it.
  answer = "ok";
  expect((await post("/v0/run_test", { workspaceId, mode: "all", shards: 2 })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "a.test.ts": `import { expect, test } from "bun:test";\nimport { a } from "./src/a";\ntest("a", () => expect(a()).toBe(1)); // v2\n` } });
  const testsOnly = await post("/v0/run_test", { workspaceId, mode: "affected", shards: 2 });
  expect([testsOnly.ok, testsOnly.totalTestsSelected]).toEqual([true, 1]);
});

test("a boundary test's pass is not reused unless the run names the outside version it was tested against", async () => {
  answer = "ok";
  const workspaceId = await upload();
  const cachedFiles = (r: any) => r.shards.filter((s: any) => s.cached).flatMap((s: any) => s.files);
  expect((await post("/v0/run_test", { workspaceId, shards: 2 })).ok).toBe(true);

  // The app changes, but nothing in the workspace does: only the unit test's pass is reused.
  answer = "broken";
  const rerun = await post("/v0/run_test", { workspaceId, shards: 2 });
  expect([rerun.ok, cachedFiles(rerun)]).toEqual([false, ["a.test.ts"]]);

  // With `externalRef`, a pass is reused only for the same outside version.
  answer = "ok";
  expect(cachedFiles(await post("/v0/run_test", { workspaceId, shards: 2, externalRef: "app@1" }))).toEqual(["a.test.ts"]);
  expect(cachedFiles(await post("/v0/run_test", { workspaceId, shards: 2, externalRef: "app@1" }))).toEqual(["a.test.ts", "e2e.test.ts"]);
  answer = "broken";
  const next = await post("/v0/run_test", { workspaceId, shards: 2, externalRef: "app@2" });
  expect([next.ok, cachedFiles(next)]).toEqual([false, ["a.test.ts"]]);
});
