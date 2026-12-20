import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-flake-"));
const planDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-flake-plan-"));
const web = makeWebHandler({ dataDir });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
  Fs.rmSync(planDir, { recursive: true, force: true });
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

/**
 * A test that lives outside testfaf's view: every execution takes the next step of its plan,
 * `p` pass, `f` fail, `t` hang. An empty plan passes. What is left of the plan says how often
 * it ran.
 */
const planned = (name: string) => {
  const plan = Path.join(planDir, `${name}.txt`);
  Fs.writeFileSync(plan, "");
  const source = `import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
test("planned", async () => {
  const left = readFileSync(${JSON.stringify(plan)}, "utf8");
  writeFileSync(${JSON.stringify(plan)}, left.slice(1));
  if (left[0] === "t") await new Promise((r) => setTimeout(r, 60_000));
  expect(left[0] ?? "p").toBe("p");
}, 120_000);
`;
  return {
    source,
    set: (steps: string) => Fs.writeFileSync(plan, steps),
    left: () => Fs.readFileSync(plan, "utf8"),
  };
};

const steady = `import { expect, test } from "bun:test";\ntest("steady", () => expect(1).toBe(1));\n`;

test("a red with no flake history and no green parent reports at once as failed", async () => {
  const t = planned("fresh");
  t.set("fp");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source },
  });
  const run = await post("/v0/run_test", { workspaceId });
  expect(run.ok).toBe(false);
  expect([run.shards[0].flakeStatus, run.shards[0].attempts]).toEqual(["failed", ["fail"]]);
  // Not rerun: the second step is still there.
  expect(t.left()).toBe("p");
});

test("a red after a green parent is rerun: fail then pass is flaky, and is neither cached nor green", async () => {
  const t = planned("parent");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "y.test.ts": steady, "src/a.ts": "export {};\n" },
  });
  const green = await post("/v0/run_test", { workspaceId, shards: 2 });
  expect(green.ok).toBe(true);
  expect(green.shards.map((s: any) => s.flakeStatus)).toEqual([undefined, undefined]);
  expect(green.shards.map((s: any) => s.attempts)).toEqual([undefined, undefined]);

  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 1;\n" } });
  t.set("fp");
  const flaky = await post("/v0/run_test", { workspaceId, shards: 2 });
  const shard = flaky.shards.find((s: any) => s.files.includes("x.test.ts"));
  expect([shard.ok, shard.flakeStatus, shard.attempts]).toEqual([false, "flaky", ["fail", "pass"]]);
  // The other shard passed and was not touched.
  expect(flaky.shards.find((s: any) => s.files.includes("y.test.ts")).flakeStatus).toBeUndefined();
  expect(flaky.ok).toBe(false);
  expect(t.left()).toBe("");

  // A failure a rerun turned green is not cached: asking again runs it again.
  t.set("p");
  const again = await post("/v0/run_test", { workspaceId, shards: 2 });
  expect(again.shards.find((s: any) => s.files.includes("x.test.ts")).cached).toBe(false);
  expect(t.left()).toBe("");
});

test("a red with flake history is rerun twice even without a green parent: three fails is failed", async () => {
  const t = planned("history");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "src/a.ts": "export {};\n" },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 1;\n" } });
  t.set("fp");
  expect((await post("/v0/run_test", { workspaceId })).shards[0].flakeStatus).toBe("flaky");

  // That revision never went green, so the next one has no green parent, only the history.
  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 2;\n" } });
  t.set("ffff");
  const run = await post("/v0/run_test", { workspaceId });
  expect([run.shards[0].flakeStatus, run.shards[0].attempts]).toEqual(["failed", ["fail", "fail", "fail"]]);
  expect(t.left()).toBe("f");
});

test("a test file the revision changed has no baseline on the green parent and is not rerun", async () => {
  const t = planned("edited");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "x.test.ts": `${t.source}// edited\n` } });
  t.set("fp");
  const run = await post("/v0/run_test", { workspaceId });
  expect([run.shards[0].flakeStatus, run.shards[0].attempts]).toEqual(["failed", ["fail"]]);
  expect(t.left()).toBe("p");
});

test("a timed-out shard reports timeout and is not rerun", async () => {
  const t = planned("timeout");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "src/a.ts": "export {};\n" },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 1;\n" } });
  t.set("tp");
  const run = await post("/v0/run_test", { workspaceId, timeoutMs: 2_000 });
  expect([run.ok, run.shards[0].flakeStatus, run.shards[0].attempts]).toEqual([false, "timeout", ["timeout"]]);
  expect(t.left()).toBe("p");
}, 30_000);

test("flake history is removed with its workspace", async () => {
  const t = planned("delete");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "src/a.ts": "export {};\n" },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 1;\n" } });
  t.set("fp");
  expect((await post("/v0/run_test", { workspaceId })).shards[0].flakeStatus).toBe("flaky");
  await web.handler(new Request(`http://localhost/v0/workspaces/${workspaceId}`, { method: "DELETE" }));

  const { Database } = await import("bun:sqlite");
  const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
  const rows = db.query("SELECT * FROM flaky_files WHERE workspace_id = ?1").all(workspaceId);
  db.close();
  expect(rows).toEqual([]);
});
