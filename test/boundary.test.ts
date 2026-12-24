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

const outside = [
  {
    runner: "playwright",
    file: "e2e/app.spec.ts",
    files: (url: string) => ({
      "package.json": "{}",
      "e2e/app.spec.ts": `import { expect, test } from "@playwright/test";\ntest("app", async ({ page }) => { await page.goto("${url}"); await expect(page.locator("body")).toHaveText("ok"); });\n`,
    }),
  },
  {
    runner: "pytest",
    file: "test_live.py",
    files: (url: string) => ({
      "test_live.py": `import requests\n\ndef test_app():\n    assert requests.get("${url}").text == "ok"\n`,
    }),
  },
];

test.each(outside)("a $runner boundary suite skips cache without a non-empty externalRef and keys on it when given", async ({ runner, file, files }) => {
  const bin = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-boundary-bin-"));
  const url = `http://127.0.0.1:${app.port}/`;
  Fs.writeFileSync(
    Path.join(bin, runner),
    `#!${process.execPath}\nconst ok = (await (await fetch("${url}")).text()) === "ok";\nconsole.log(ok ? "  1 passed (0.1s)" : "  1 failed");\nprocess.exit(ok ? 0 : 1);\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    answer = "ok";
    const { workspaceId, detected } = await post("/v0/upload_test", { runner, files: files(url) });
    expect([detected.kind, detected.testFiles]).toEqual([runner, [file]]);
    const run = async (externalRef?: string) => {
      const r = await post("/v0/run_test", { workspaceId, ...(externalRef !== undefined ? { externalRef } : {}) });
      return [r.ok, r.failed, r.executedShards, r.cachedShards];
    };
    const passedNow = [true, 0, 1, 0];
    const passedFromCache = [true, 0, 0, 1];
    const failedNow = [false, 1, 1, 0];

    // Without externalRef (or with a blank one), every run executes live.
    expect(await run()).toEqual(passedNow);
    expect(await run()).toEqual(passedNow);
    expect(await run("")).toEqual(passedNow);
    expect(await run("")).toEqual(passedNow);
    expect(await run("   ")).toEqual(passedNow);
    expect(await run("   ")).toEqual(passedNow);

    // With a non-empty externalRef, the pass is cached and reused for the same ref.
    expect(await run("app@1")).toEqual(passedNow);
    expect(await run("app@1")).toEqual(passedFromCache);

    // A new externalRef (or omitting it) runs fresh against the external app.
    answer = "broken";
    expect(await run("app@2")).toEqual(failedNow);
    expect(await run()).toEqual(failedNow);
  } finally {
    process.env.PATH = path;
    Fs.rmSync(bin, { recursive: true, force: true });
  }
});

test("a non-boundary pytest suite is cached normally and unaffected by externalRef", async () => {
  const bin = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-pytest-unit-bin-"));
  Fs.writeFileSync(
    Path.join(bin, "pytest"),
    `#!${process.execPath}\nconsole.log("1 passed in 0.01s");\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "pytest",
      files: { "test_unit.py": "def test_math():\n    assert 1 + 1 == 2\n" },
    });
    const first = await post("/v0/run_test", { workspaceId });
    expect([first.ok, first.executedShards, first.cachedShards]).toEqual([true, 1, 0]);
    const second = await post("/v0/run_test", { workspaceId });
    expect([second.ok, second.executedShards, second.cachedShards]).toEqual([true, 0, 1]);
    const withRef = await post("/v0/run_test", { workspaceId, externalRef: "app@2" });
    expect([withRef.ok, withRef.executedShards, withRef.cachedShards]).toEqual([true, 0, 1]);
  } finally {
    process.env.PATH = path;
    Fs.rmSync(bin, { recursive: true, force: true });
  }
});
