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

/** Uploads `t`'s test under `repo` and makes it flip once, which records flake history. */
const flipOnce = async (t: ReturnType<typeof planned>, repo: string) => {
  const { workspaceId } = await post("/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source, "src/a.ts": "export {};\n" },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 1;\n" } });
  t.set("fp");
  expect((await post("/v0/run_test", { workspaceId })).shards[0].flakeStatus).toBe("flaky");
  return workspaceId;
};

/** A fresh upload under `repo` whose first run is red: only flake history can make it doubtful. */
const firstRedRun = async (t: ReturnType<typeof planned>, repo: string) => {
  const { workspaceId } = await post("/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source },
  });
  t.set("fp");
  return (await post("/v0/run_test", { workspaceId })).shards[0];
};

test("flake history follows the repo into a new upload of it", async () => {
  const t = planned("repo-shared");
  await flipOnce(t, "acme/shared");
  const shard = await firstRedRun(t, "acme/shared");
  expect([shard.flakeStatus, shard.attempts]).toEqual(["flaky", ["fail", "pass"]]);
  expect(t.left()).toBe("");
});

test("another repo does not see that flake history", async () => {
  const t = planned("repo-other");
  await flipOnce(t, "acme/one");
  const shard = await firstRedRun(t, "acme/two");
  expect([shard.flakeStatus, shard.attempts]).toEqual(["failed", ["fail"]]);
  expect(t.left()).toBe("p");
});

test("flake history outlives its workspace", async () => {
  const t = planned("delete");
  const workspaceId = await flipOnce(t, "acme/deleted");
  await web.handler(new Request(`http://localhost/v0/workspaces/${workspaceId}`, { method: "DELETE" }));

  const shard = await firstRedRun(t, "acme/deleted");
  expect([shard.flakeStatus, shard.attempts]).toEqual(["flaky", ["fail", "pass"]]);
});

test("flake history kept per workspace moves to the workspace's repo on startup", async () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-flake-migrate-"));
  try {
    const first = makeWebHandler({ dataDir: dir });
    const upload = async (body: unknown) =>
      (await (
        await first.handler(
          new Request("http://localhost/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      ).json()) as any;
    const named = await upload({ repo: "acme/legacy", runner: "bun", files: { "package.json": "{}", "a.test.ts": steady } });
    const unnamed = await upload({ name: "plain", runner: "bun", files: { "package.json": "{}", "a.test.ts": steady } });
    await first.dispose();

    // The table as #27 shipped it, with one row whose workspace is gone.
    const { Database } = await import("bun:sqlite");
    const db = new Database(Path.join(dir, "testfaf.db"));
    db.exec(`DROP TABLE flaky_files;
      CREATE TABLE flaky_files (workspace_id TEXT NOT NULL, runner TEXT NOT NULL, file TEXT NOT NULL,
        flips INTEGER NOT NULL, last_flip_at TEXT NOT NULL, PRIMARY KEY (workspace_id, runner, file));`);
    const row = db.query("INSERT INTO flaky_files VALUES (?1, 'bun', ?2, ?3, ?4)");
    row.run(named.workspaceId, "a.test.ts", 2, "2026-12-01T00:00:00.000Z");
    row.run(unnamed.workspaceId, "a.test.ts", 1, "2026-12-02T00:00:00.000Z");
    row.run("ws_gone", "a.test.ts", 5, "2026-12-03T00:00:00.000Z");
    db.close();

    const second = makeWebHandler({ dataDir: dir });
    // A request makes sure the store has opened (and migrated) the database.
    await second.handler(new Request(`http://localhost/v0/workspaces/${named.workspaceId}`));
    await second.dispose();

    const after = new Database(Path.join(dir, "testfaf.db"), { readonly: true });
    const rows = after.query("SELECT repo_id, runner, file, flips FROM flaky_files ORDER BY repo_id").all();
    after.close();
    expect(rows).toEqual([
      { repo_id: "acme/legacy", runner: "bun", file: "a.test.ts", flips: 2 },
      { repo_id: "plain", runner: "bun", file: "a.test.ts", flips: 1 },
    ]);
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("consistent failure after a green parent is a regression with parent revision evidence", async () => {
  const { workspaceId, revisionId: parentRev } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
      "add.test.ts": `import { expect, test } from "bun:test";
import { add } from "./src/add.ts";
test("adds", () => expect(add(1, 2)).toBe(3));
`,
    },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);

  await post("/v0/modify_test", {
    workspaceId,
    files: { "src/add.ts": "export const add = (a: number, b: number) => a - b;\n" },
  });
  const run = await post("/v0/run_test", { workspaceId });
  expect(run.ok).toBe(false);
  expect(run.shards[0].flakeStatus).toBe("regression");
  expect(run.shards[0].evidence).toBe(`passed on parent revision ${parentRev}`);
  expect(run.shards[0].attempts).toEqual(["fail", "fail", "fail"]);
  expect(run.shards[0].tests[0]).toMatchObject({
    id: "add.test.ts::adds",
    status: "failed",
    flakeStatus: "regression",
    evidence: `passed on parent revision ${parentRev}`,
  });
});

test("per-test regression distinguishes newly broken tests from already-failing tests in the same file", async () => {
  const { workspaceId, revisionId: parentRev } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/math.ts": "export const a = () => 1;\nexport const b = () => 0;\n",
      "math.test.ts": `import { expect, test } from "bun:test";
import { a, b } from "./src/math.ts";
test("a works", () => expect(a()).toBe(1));
test("b works", () => expect(b()).toBe(2));
`,
    },
  });
  // Parent is red overall (b fails), but "a works" passed.
  const parentRun = await post("/v0/run_test", { workspaceId, noCache: true });
  expect(parentRun.ok).toBe(false);
  expect(parentRun.shards[0].flakeStatus).toBe("failed");
  expect(parentRun.shards[0].evidence).toBeUndefined();

  // Break a() too.
  await post("/v0/modify_test", {
    workspaceId,
    files: { "src/math.ts": "export const a = () => 99;\nexport const b = () => 0;\n" },
  });
  const childRun = await post("/v0/run_test", { workspaceId });
  expect(childRun.ok).toBe(false);
  expect(childRun.shards[0].flakeStatus).toBe("regression");
  expect(childRun.shards[0].evidence).toBe(`passed on parent revision ${parentRev}`);

  const testA = childRun.shards[0].tests.find((t: any) => t.name === "a works");
  const testB = childRun.shards[0].tests.find((t: any) => t.name === "b works");
  expect(testA).toMatchObject({
    status: "failed",
    flakeStatus: "regression",
    evidence: `passed on parent revision ${parentRev}`,
  });
  expect(testB).toMatchObject({ status: "failed", flakeStatus: "failed" });
  expect(testB.evidence).toBeUndefined();
});

test("already-failing test stays failed (not regression) when it still fails on child", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/val.ts": "export const v = 0;\n",
      "val.test.ts": `import { expect, test } from "bun:test";
import { v } from "./src/val.ts";
test("v is 1", () => expect(v).toBe(1));
`,
    },
  });
  expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);

  await post("/v0/modify_test", { workspaceId, files: { "src/val.ts": "export const v = 2;\n" } });
  const childRun = await post("/v0/run_test", { workspaceId });
  expect(childRun.shards[0].flakeStatus).toBe("failed");
  expect(childRun.shards[0].evidence).toBeUndefined();
  expect(childRun.shards[0].tests[0].flakeStatus).toBe("failed");
  expect(childRun.shards[0].tests[0].evidence).toBeUndefined();
});

test("file-level regression works for runners without per-test results (node-test)", async () => {
  const { workspaceId, revisionId: parentRev } = await post("/v0/upload_test", {
    runner: "node-test",
    files: {
      "package.json": JSON.stringify({ type: "module" }),
      "src/a.mjs": "export const a = 1;\n",
      "src/b.mjs": "export const b = 0;\n",
      "a.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { a } from "./src/a.mjs";
test("a", () => assert.equal(a, 1));
`,
      "b.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { b } from "./src/b.mjs";
test("b", () => assert.equal(b, 2));
`,
    },
  });
  // Parent runs in 2 shards: a.test.mjs passes, b.test.mjs fails (so parent is not green overall).
  const parentRun = await post("/v0/run_test", { workspaceId, shards: 2, noCache: true });
  expect(parentRun.ok).toBe(false);

  // Child breaks src/a.mjs while b stays broken.
  await post("/v0/modify_test", { workspaceId, files: { "src/a.mjs": "export const a = 99;\n" } });
  const childRun = await post("/v0/run_test", { workspaceId, shards: 2 });
  const shardA = childRun.shards.find((s: any) => s.files.includes("a.test.mjs"));
  const shardB = childRun.shards.find((s: any) => s.files.includes("b.test.mjs"));
  expect(shardA.tests).toBeUndefined();
  expect(shardA.flakeStatus).toBe("regression");
  expect(shardA.evidence).toBe(`passed on parent revision ${parentRev}`);
  expect(shardB.flakeStatus).toBe("failed");
  expect(shardB.evidence).toBeUndefined();
});

test("regression is detected via shard_cache on parent hash even without pass history rows", async () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-regression-cache-"));
  try {
    const srv = makeWebHandler({ dataDir: dir });
    const req = async (path: string, body: unknown) =>
      (await (
        await srv.handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      ).json()) as any;
    const { workspaceId, revisionId: parentRev } = await req("/v0/upload_test", {
      runner: "bun",
      files: {
        "package.json": "{}",
        "src/x.ts": "export const x = 1;\n",
        "x.test.ts": `import { expect, test } from "bun:test";
import { x } from "./src/x.ts";
test("x", () => expect(x).toBe(1));
`,
      },
    });
    expect((await req("/v0/run_test", { workspaceId })).ok).toBe(true);
    await srv.dispose();

    // Simulate a legacy DB that only has shard_cache (no green_runs or passed_tests).
    const { Database } = await import("bun:sqlite");
    const db = new Database(Path.join(dir, "testfaf.db"));
    db.exec("DELETE FROM green_runs;");
    const hasPassed = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'passed_tests'").get();
    if (hasPassed) db.exec("DELETE FROM passed_tests;");
    db.close();

    const srv2 = makeWebHandler({ dataDir: dir });
    const req2 = async (path: string, body: unknown) =>
      (await (
        await srv2.handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      ).json()) as any;
    await req2("/v0/modify_test", { workspaceId, files: { "src/x.ts": "export const x = 2;\n" } });
    const run = await req2("/v0/run_test", { workspaceId });
    await srv2.dispose();

    expect(run.shards[0].flakeStatus).toBe("regression");
    expect(run.shards[0].evidence).toBe(`passed on parent revision ${parentRev}`);
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});
