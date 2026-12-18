import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-affected-green-"));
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

const passing = (name: string) => `import { expect, test } from "bun:test";\ntest("${name}", () => expect(1).toBe(1));\n`;
const upload = async () => {
  const files = { "package.json": "{}", "a.test.ts": passing("a"), "b.test.ts": passing("b") };
  const { workspaceId } = await post("/v0/upload_test", { files, runner: "bun" });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  return workspaceId as string;
};

test("affected with nothing changed is green only for an unfiltered run of the workspace's runner", async () => {
  const workspaceId = await upload();
  const filtered = await post("/v0/run_test", { workspaceId, mode: "affected", filter: "typo" });
  expect([filtered.ok, filtered.passed]).toEqual([false, 0]);
  expect(filtered.message).toStartWith("No tests ran");
  const otherRunner = await post("/v0/run_test", { workspaceId, mode: "affected", runner: "node-test" });
  // Green is kept per runner: node-test was never green here, so it runs every test instead
  // of borrowing bun's green run.
  expect(otherRunner.ok).toBe(false);
  expect(otherRunner.totalTestsSelected).toBe(2);
  expect((await post("/v0/run_test", { workspaceId, mode: "affected" })).ok).toBe(true);
});

test("affected is not green after an edit that skips every test it selects", async () => {
  const workspaceId = await upload();
  await post("/v0/modify_test", {
    workspaceId,
    files: { "a.test.ts": `import { expect, test } from "bun:test";\ntest.skip("a", () => expect(1).toBe(2));\n` },
  });
  const r = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect([r.ok, r.passed, r.totalTestsSelected]).toEqual([false, 0, 1]);
  expect(r.message).toBe("No tests ran: every test was skipped.");
  // It was not recorded as green, so the next affected run still selects the edited file.
  expect((await post("/v0/run_test", { workspaceId, mode: "affected" })).ok).toBe(false);
});

test("every run says how it chose its tests", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    files: { "package.json": "{}", "a.test.ts": passing("a"), "b.test.ts": passing("b") },
    runner: "bun",
  });
  const coverage = async (body: object) => (await post("/v0/run_test", { workspaceId, ...body })).selection;

  expect(await coverage({ mode: "affected" })).toEqual({
    coverage: "full",
    reason: "No green run of bun yet; running all tests",
  });
  expect((await coverage({})).coverage).toBe("full");
  expect(await coverage({ mode: "affected" })).toEqual({
    coverage: "unchanged",
    reason: "Nothing changed since everything passed",
  });

  await post("/v0/modify_test", { workspaceId, files: { "a.test.ts": passing("a2") } });
  const graph = await post("/v0/run_test", { workspaceId, mode: "affected" });
  expect([graph.selection.coverage, graph.totalTestsSelected]).toEqual(["graph", 1]);
  expect(graph.selection.reason).toBe("Selected 1/2 tests from 1 changed file(s)");

  expect(await coverage({ mode: "files", files: ["b.test.ts"] })).toEqual({
    coverage: "files",
    reason: "Running the 1 file(s) named",
  });
});
