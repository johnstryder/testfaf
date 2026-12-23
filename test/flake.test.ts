import { afterAll, expect, test } from "bun:test";
import * as Crypto from "node:crypto";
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

const expectedPeersHash = (files: ReadonlyArray<string>) =>
  Crypto.createHash("sha256").update(JSON.stringify([...files].sort())).digest("hex");

test("a file that fails with shard-mates on a confirmed failure but passes alone reports order_dependent and records shardPeersHash", async () => {
  // a.test.ts leaks state into the shared process; b.test.ts fails only when a.test.ts ran in the same shard.
  const polluter = `import { expect, test } from "bun:test";
test("pollutes env", () => {
  process.env.TESTFAF_ORDER_DEP_LEAK = "1";
  expect(1).toBe(1);
});
`;
  const victim = `import { expect, test } from "bun:test";
test("expects clean env", () => {
  expect(process.env.TESTFAF_ORDER_DEP_LEAK).toBeUndefined();
});
`;
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": steady, "b.test.ts": victim },
  });
  // Green parent revision so the next failure is in doubt and confirmed by peer reruns.
  expect((await post("/v0/run_test", { workspaceId, shards: 1 })).ok).toBe(true);

  await post("/v0/modify_test", { workspaceId, files: { "a.test.ts": polluter } });
  const run = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(run.ok).toBe(false);
  expect(run.shards).toHaveLength(1);
  const shard = run.shards[0];
  expect(shard.ok).toBe(false);
  expect(shard.flakeStatus).toBe("order_dependent");
  expect(shard.attempts).toEqual(["fail", "fail", "fail", "pass(alone)"]);
  expect(shard.shardPeersHash).toBe(expectedPeersHash(["a.test.ts", "b.test.ts"]));

  // Never cached: asking again runs the shard again.
  const again = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(again.shards[0].cached).toBe(false);
  expect(again.shards[0].flakeStatus).toBe("order_dependent");
});

test("a file that fails both with shard-mates and alone stays failed and records shardPeersHash", async () => {
  const broken = `import { expect, test } from "bun:test";
import { v } from "./src/val.ts";
test("checks val", () => {
  expect(v).toBe(1);
});
`;
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "src/val.ts": "export const v = 1;\n", "a.test.ts": steady, "b.test.ts": broken },
  });
  expect((await post("/v0/run_test", { workspaceId, shards: 1 })).ok).toBe(true);

  await post("/v0/modify_test", { workspaceId, files: { "src/val.ts": "export const v = 2;\n" } });
  const run = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(run.ok).toBe(false);
  const shard = run.shards[0];
  expect(shard.flakeStatus).toBe("failed");
  expect(shard.attempts).toEqual(["fail", "fail", "fail", "fail(alone)"]);
  expect(shard.shardPeersHash).toBe(expectedPeersHash(["a.test.ts", "b.test.ts"]));
});

test("a multi-file red that is not in doubt reports immediately without rerunning alone (D2)", async () => {
  const broken = `import { expect, test } from "bun:test";
test("always broken", () => {
  expect(1).toBe(2);
});
`;
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": steady, "b.test.ts": broken },
  });
  const run = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(run.ok).toBe(false);
  const shard = run.shards[0];
  expect(shard.flakeStatus).toBe("failed");
  expect(shard.attempts).toEqual(["fail"]);
  expect(shard.shardPeersHash).toBe(expectedPeersHash(["a.test.ts", "b.test.ts"]));
});

test("a single-file shard is not rerun alone, and still records shardPeersHash", async () => {
  const t = planned("solo-fail");
  t.set("fp");
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "x.test.ts": t.source },
  });
  const run = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(run.shards[0].flakeStatus).toBe("failed");
  expect(run.shards[0].attempts).toEqual(["fail"]);
  expect(run.shards[0].shardPeersHash).toBe(expectedPeersHash(["x.test.ts"]));
  expect(t.left()).toBe("p");
});

test("order_dependent does not add files to flaky_files history", async () => {
  const polluter = `import { expect, test } from "bun:test";
test("pollutes", () => {
  process.env.TESTFAF_ORDER_DEP_NO_FLIP = "1";
  expect(1).toBe(1);
});
`;
  const victim = `import { expect, test } from "bun:test";
test("checks", () => {
  expect(process.env.TESTFAF_ORDER_DEP_NO_FLIP).toBeUndefined();
});
`;
  const repo = "acme/order-dep-no-flip";
  const { workspaceId } = await post("/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": steady, "b.test.ts": victim },
  });
  expect((await post("/v0/run_test", { workspaceId, shards: 1 })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "a.test.ts": polluter } });
  const run = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(run.shards[0].flakeStatus).toBe("order_dependent");

  // A fresh upload of the same repo with a single failing b.test.ts must NOT be treated as having flake history.
  const t = planned("order-dep-check-history");
  t.set("fp");
  const second = await post("/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "b.test.ts": t.source },
  });
  const check = await post("/v0/run_test", { workspaceId: second.workspaceId, shards: 1 });
  expect(check.shards[0].flakeStatus).toBe("failed");
  expect(check.shards[0].attempts).toEqual(["fail"]);
  expect(t.left()).toBe("p");
});

test("a shard with one order-dependent file and one genuinely broken file stays failed", async () => {
  const polluter = `import { expect, test } from "bun:test";
test("pollutes", () => {
  process.env.TESTFAF_ORDER_DEP_MIXED = "1";
  expect(1).toBe(1);
});
`;
  const victim = `import { expect, test } from "bun:test";
test("checks", () => {
  expect(process.env.TESTFAF_ORDER_DEP_MIXED).toBeUndefined();
});
`;
  const broken = `import { expect, test } from "bun:test";
import { v } from "./src/val.ts";
test("broken", () => {
  expect(v).toBe(1);
});
`;
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "src/val.ts": "export const v = 1;\n", "a.test.ts": steady, "b.test.ts": victim, "c.test.ts": broken },
  });
  expect((await post("/v0/run_test", { workspaceId, shards: 1 })).ok).toBe(true);
  await post("/v0/modify_test", { workspaceId, files: { "a.test.ts": polluter, "src/val.ts": "export const v = 2;\n" } });
  const run = await post("/v0/run_test", { workspaceId, shards: 1 });
  expect(run.ok).toBe(false);
  expect(run.shards[0].flakeStatus).toBe("failed");
  expect(run.shards[0].attempts).toEqual(["fail", "fail", "fail", "pass(alone)", "fail(alone)"]);
  expect(run.shards[0].shardPeersHash).toBe(expectedPeersHash(["a.test.ts", "b.test.ts", "c.test.ts"]));
});

test("passing and cached shards also record a consistent shardPeersHash", async () => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": steady, "b.test.ts": steady },
  });
  const first = await post("/v0/run_test", { workspaceId, shards: 1 });
  const second = await post("/v0/run_test", { workspaceId, shards: 1 });
  const expected = expectedPeersHash(["a.test.ts", "b.test.ts"]);
  expect(first.shards[0].cached).toBe(false);
  expect(second.shards[0].cached).toBe(true);
  expect(first.shards[0].shardPeersHash).toBe(expected);
  expect(second.shards[0].shardPeersHash).toBe(expected);
});
