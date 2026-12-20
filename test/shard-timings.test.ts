import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-shard-timings-"));
const web = makeWebHandler({ dataDir });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
});
const call = async (method: string, path: string, body?: unknown) =>
  (await (
    await web.handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
  ).json()) as any;
const post = (path: string, body: unknown) => call("POST", path, body);

const sleeper = (ms: number) =>
  `import { expect, test } from "bun:test";\ntest("sleeps ${ms}", async () => { await Bun.sleep(${ms}); expect(1).toBe(1); });\n`;

test("every executed shard reports its phases, and a cache hit its original time", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": sleeper(250), "b.test.ts": sleeper(20), "c.test.ts": sleeper(20) },
  });

  const cold = await post("/v0/run_test", { workspaceId, shards: 3 });
  expect([cold.ok, cold.executedShards]).toEqual([true, 3]);
  for (const s of cold.shards) {
    expect(s.cachedFromMs).toBeUndefined();
    expect(s.dispatchedAt).toBeGreaterThanOrEqual(0);
    expect(s.readyAt).toBeGreaterThanOrEqual(s.dispatchedAt);
    // Startup ends where the runner's own report says test work began.
    expect(s.workStartAt).toBeGreaterThanOrEqual(s.readyAt);
    expect(s.endAt).toBeGreaterThanOrEqual(s.workStartAt);
    expect(s.endAt).toBeLessThanOrEqual(cold.wallTimeMs);
  }
  const slow = cold.shards.find((s: any) => s.files.includes("a.test.ts"));
  expect(slow.endAt - slow.workStartAt).toBeGreaterThanOrEqual(240);

  expect(cold.imbalance.maxOverMean).toBeGreaterThan(1);
  expect(cold.imbalance.tailWasteMs).toBeGreaterThan(0);
  expect(cold.imbalance.floorMs).toBeGreaterThanOrEqual(240);
  expect(cold.suites[0].imbalance).toEqual(cold.imbalance);

  const warm = await post("/v0/run_test", { workspaceId, shards: 3 });
  expect([warm.ok, warm.cachedShards]).toEqual([true, 3]);
  for (const s of warm.shards) {
    const before = cold.shards.find((c: any) => c.cacheKey === s.cacheKey);
    expect(s.durationMs).toBe(0);
    expect(s.cachedFromMs).toBe(before.durationMs);
    expect(s.endAt).toBeGreaterThanOrEqual(s.dispatchedAt);
    expect([s.readyAt, s.workStartAt]).toEqual([undefined, undefined]);
  }
  // Nothing ran, so there is no imbalance to report.
  expect(warm.imbalance).toBeUndefined();
});

test("per-file durations, kept per repoId + runner, balance the next upload with LPT", async () => {
  const files = {
    "package.json": "{}",
    "a.test.ts": sleeper(400),
    "b.test.ts": sleeper(5),
    "c.test.ts": sleeper(5),
    "d.test.ts": sleeper(5),
  };
  const first = await post("/v0/upload_test", { runner: "bun", repo: "acme/balance", name: "one", files });
  expect(first.repoId).toBe("acme/balance");

  // No history yet: every file weighs the same, so they are dealt by path.
  const cold = await post("/v0/run_test", { workspaceId: first.workspaceId, shards: 2 });
  expect(cold.shards.map((s: any) => s.files)).toEqual([
    ["a.test.ts", "c.test.ts"],
    ["b.test.ts", "d.test.ts"],
  ]);

  // Asking again already knows a.test.ts is slow, but every shard of the frozen split is
  // cached, and a hit costs nothing however uneven the split: nothing runs.
  const repeat = await post("/v0/run_test", { workspaceId: first.workspaceId, shards: 2 });
  expect([repeat.cachedShards, repeat.executedShards]).toEqual([2, 0]);
  expect(repeat.shards.map((s: any) => s.files)).toEqual(cold.shards.map((s: any) => s.files));

  const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
  const rows = () =>
    db
      .query("SELECT file, samples FROM file_durations WHERE repo_id = ?1 AND runner = 'bun' ORDER BY file")
      .all("acme/balance") as Array<{ file: string; samples: number }>;
  expect(rows().map((r) => [r.file, r.samples])).toEqual([
    ["a.test.ts", 1],
    ["b.test.ts", 1],
    ["c.test.ts", 1],
    ["d.test.ts", 1],
  ]);

  // A filtered run runs only some tests, so its times say nothing about the files.
  await post("/v0/run_test", { workspaceId: first.workspaceId, shards: 2, filter: "sleeps", noCache: true });
  expect(rows().every((r) => r.samples === 1)).toBe(true);

  // Durations outlive the workspace.
  await call("DELETE", `/v0/workspaces/${first.workspaceId}`);

  const second = await post("/v0/upload_test", { runner: "bun", repo: "acme/balance", name: "two", files });
  const balanced = await post("/v0/run_test", { workspaceId: second.workspaceId, shards: 2 });
  expect(balanced.ok).toBe(true);
  expect(balanced.shards.map((s: any) => s.files)).toEqual([["a.test.ts"], ["b.test.ts", "c.test.ts", "d.test.ts"]]);
  expect(rows().every((r) => r.samples === 2)).toBe(true);

  // The layout is frozen: asking again, after the estimates moved, keeps every shard's cache key.
  const again = await post("/v0/run_test", { workspaceId: second.workspaceId, shards: 2 });
  expect([again.cachedShards, again.executedShards]).toEqual([2, 0]);
  db.close();
});

test("without an explicit repo, the upload name keys the history", async () => {
  const up = await post("/v0/upload_test", { runner: "bun", name: "named", files: { "package.json": "{}", "a.test.ts": sleeper(1) } });
  expect(up.repoId).toBe("named");
});
