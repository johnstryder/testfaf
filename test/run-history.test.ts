import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-run-history-"));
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

const passTest = (label: string, sleepMs = 15) =>
  `import { expect, test } from "bun:test";\ntest(${JSON.stringify(label)}, async () => { await Bun.sleep(${sleepMs}); expect(1).toBe(1); });\n`;

const failTest = `import { expect, test } from "bun:test";\ntest("fails", () => expect(1).toBe(2));\n`;

const hangTest = `import { test } from "bun:test";\ntest("hangs", async () => { await new Promise((r) => setTimeout(r, 60_000)); }, 120_000);\n`;

test("runs stores repo_id and shard_runs appends one row per shard with timings and cache savings", async () => {
  const up = await post("/v0/upload_test", {
    repo: "acme/history",
    name: "upload-one",
    runner: "bun",
    files: {
      "package.json": "{}",
      "a.test.ts": passTest("a", 25),
      "b.test.ts": passTest("b", 25),
      "c.test.ts": passTest("c", 25),
    },
  });
  expect(up.repoId).toBe("acme/history");

  const cold = await post("/v0/run_test", { workspaceId: up.workspaceId, shards: 2 });
  expect([cold.ok, cold.executedShards, cold.cachedShards]).toEqual([true, 2, 0]);

  const warm = await post("/v0/run_test", { workspaceId: up.workspaceId, shards: 2 });
  expect([warm.ok, warm.executedShards, warm.cachedShards]).toEqual([true, 0, 2]);

  const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
  try {
    const runRows = db
      .query("SELECT run_id, repo_id, workspace_id, snapshot_hash, runner, ok FROM runs WHERE repo_id = ?1 ORDER BY rowid")
      .all("acme/history") as Array<Record<string, unknown>>;
    expect(runRows).toEqual([
      {
        run_id: cold.runId,
        repo_id: "acme/history",
        workspace_id: up.workspaceId,
        snapshot_hash: up.snapshotHash,
        runner: "bun",
        ok: 1,
      },
      {
        run_id: warm.runId,
        repo_id: "acme/history",
        workspace_id: up.workspaceId,
        snapshot_hash: up.snapshotHash,
        runner: "bun",
        ok: 1,
      },
    ]);

    const coldShards = db
      .query("SELECT * FROM shard_runs WHERE run_id = ?1 ORDER BY shard_index")
      .all(cold.runId) as Array<Record<string, any>>;
    expect(coldShards.length).toBe(2);
    for (const [i, row] of coldShards.entries()) {
      const shard = cold.shards[i];
      expect(row.repo_id).toBe("acme/history");
      expect(row.workspace_id).toBe(up.workspaceId);
      expect(row.revision_id).toBe(up.revisionId);
      expect(row.snapshot_hash).toBe(up.snapshotHash);
      expect(row.runner).toBe("bun");
      expect(row.isolation).toBe("process");
      expect(row.shard_index).toBe(shard.shardIndex);
      expect(row.shard_count).toBe(2);
      expect(JSON.parse(row.files_json)).toEqual(shard.files);
      expect(row.ok).toBe(1);
      expect(row.exit_code).toBe(0);
      expect(row.cached).toBe(0);
      expect(row.saved_ms).toBe(0);
      expect(row.timed_out).toBe(0);
      expect(row.duration_ms).toBe(shard.durationMs);
      expect(row.dispatched_at).toBe(shard.dispatchedAt);
      expect(row.ready_at).toBe(shard.readyAt);
      expect(row.work_start_at).toBe(shard.workStartAt);
      expect(row.end_at).toBe(shard.endAt);
    }

    // Append-only: warm run adds 2 more rows without overwriting cold run's rows.
    const warmShards = db
      .query("SELECT * FROM shard_runs WHERE run_id = ?1 ORDER BY shard_index")
      .all(warm.runId) as Array<Record<string, any>>;
    expect(warmShards.length).toBe(2);
    for (const [i, row] of warmShards.entries()) {
      const shard = warm.shards[i];
      const before = cold.shards.find((s: any) => s.cacheKey === shard.cacheKey);
      expect(row.cached).toBe(1);
      expect(row.duration_ms).toBe(0);
      expect(row.saved_ms).toBe(before.durationMs);
      expect(row.saved_ms).toBeGreaterThan(0);
      expect(row.timed_out).toBe(0);
      expect(row.exit_code).toBe(0);
      expect(row.ready_at).toBeNull();
      expect(row.work_start_at).toBeNull();
    }

    const totalForRepo = db
      .query("SELECT COUNT(*) AS n FROM shard_runs WHERE repo_id = ?1")
      .get("acme/history") as { n: number };
    expect(totalForRepo.n).toBe(4);
  } finally {
    db.close();
  }
});

test("shard_runs records failing and timed-out shards with exit_code and timed_out", async () => {
  const up = await post("/v0/upload_test", {
    repo: "acme/outcomes",
    runner: "bun",
    files: {
      "package.json": "{}",
      "fail.test.ts": failTest,
      "hang.test.ts": hangTest,
    },
  });

  const run = await post("/v0/run_test", { workspaceId: up.workspaceId, shards: 2, timeoutMs: 1_500 });
  expect(run.ok).toBe(false);

  const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
  try {
    const rows = db
      .query("SELECT files_json, ok, exit_code, cached, saved_ms, timed_out, duration_ms, flake_status, attempts_json FROM shard_runs WHERE run_id = ?1")
      .all(run.runId) as Array<Record<string, any>>;
    expect(rows.length).toBe(2);

    const failRow = rows.find((r) => JSON.parse(r.files_json).includes("fail.test.ts"))!;
    expect(failRow.ok).toBe(0);
    expect(failRow.exit_code).not.toBe(0);
    expect(failRow.cached).toBe(0);
    expect(failRow.saved_ms).toBe(0);
    expect(failRow.timed_out).toBe(0);
    expect(failRow.flake_status).toBe("failed");
    expect(JSON.parse(failRow.attempts_json)).toEqual(["fail"]);

    const hangRow = rows.find((r) => JSON.parse(r.files_json).includes("hang.test.ts"))!;
    expect(hangRow.ok).toBe(0);
    expect(hangRow.exit_code).toBe(124);
    expect(hangRow.cached).toBe(0);
    expect(hangRow.saved_ms).toBe(0);
    expect(hangRow.timed_out).toBe(1);
    expect(hangRow.flake_status).toBe("timeout");
    expect(JSON.parse(hangRow.attempts_json)).toEqual(["timeout"]);
  } finally {
    db.close();
  }
}, 30_000);

test("runs and shard_runs outlive workspace deletion and have no account or tenant columns", async () => {
  const up = await post("/v0/upload_test", {
    repo: "acme/survives-gc",
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": passTest("a", 5) },
  });
  const run = await post("/v0/run_test", { workspaceId: up.workspaceId });
  expect(run.ok).toBe(true);

  await call("DELETE", `/v0/workspaces/${up.workspaceId}`);

  const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
  try {
    const runRows = db.query("SELECT run_id, repo_id FROM runs WHERE repo_id = ?1").all("acme/survives-gc");
    expect(runRows).toEqual([{ run_id: run.runId, repo_id: "acme/survives-gc" }]);

    const shardRows = db.query("SELECT run_id, repo_id FROM shard_runs WHERE repo_id = ?1").all("acme/survives-gc");
    expect(shardRows).toEqual([{ run_id: run.runId, repo_id: "acme/survives-gc" }]);

    for (const table of ["runs", "shard_runs"]) {
      const cols = (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols.filter((c) => /account|tenant/i.test(c))).toEqual([]);
    }
  } finally {
    db.close();
  }
});

test("existing runs rows without repo_id are backfilled from workspaces on startup", async () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-runs-migrate-"));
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
    const named = await upload({ repo: "acme/migrated", runner: "bun", files: { "package.json": "{}", "a.test.ts": passTest("a", 1) } });
    const plain = await upload({ name: "plain-repo", runner: "bun", files: { "package.json": "{}", "a.test.ts": passTest("a", 1) } });
    await first.dispose();

    // Simulate pre-#53 `runs` table without `repo_id` and without `shard_runs`.
    const db = new Database(Path.join(dir, "testfaf.db"));
    db.exec(`
      DROP TABLE IF EXISTS shard_runs;
      DROP TABLE runs;
      CREATE TABLE runs (
        run_id TEXT NOT NULL,
        runner TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        mode TEXT NOT NULL,
        isolation TEXT NOT NULL,
        filtered INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        coverage TEXT NOT NULL,
        reason TEXT NOT NULL,
        selected_json TEXT NOT NULL,
        total_tests INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        failed INTEGER NOT NULL,
        skipped INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        escaped_json TEXT,
        PRIMARY KEY (run_id, runner)
      );
    `);
    const ins = db.query(
      `INSERT INTO runs VALUES (?1, 'bun', ?2, ?3, 'hash', 'all', 'process', 0, 1, 'full', 'all', '["a.test.ts"]', 1, 1, 0, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', NULL)`,
    );
    ins.run("run_named", named.workspaceId, named.revisionId);
    ins.run("run_plain", plain.workspaceId, plain.revisionId);
    db.close();

    const second = makeWebHandler({ dataDir: dir });
    await second.handler(new Request(`http://localhost/v0/workspaces/${named.workspaceId}`));
    await second.dispose();

    const after = new Database(Path.join(dir, "testfaf.db"), { readonly: true });
    const rows = after.query("SELECT run_id, repo_id FROM runs ORDER BY run_id").all();
    const tables = after
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shard_runs'")
      .all();
    after.close();

    expect(rows).toEqual([
      { run_id: "run_named", repo_id: "acme/migrated" },
      { run_id: "run_plain", repo_id: "plain-repo" },
    ]);
    expect(tables).toEqual([{ name: "shard_runs" }]);
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});
