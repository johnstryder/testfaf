import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { defaultTestfafConfig } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";

const MS_PER_DAY = 86_400_000;

const planDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-quarantine-plan-"));
const dataDirs: Array<string> = [];
afterAll(() => {
  Fs.rmSync(planDir, { recursive: true, force: true });
  for (const dir of dataDirs) Fs.rmSync(dir, { recursive: true, force: true });
});

const makeHarness = (
  overrides: Parameters<typeof makeWebHandler>[0] = {},
) => {
  const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-quarantine-"));
  dataDirs.push(dataDir);
  let currentTime = new Date("2026-12-01T00:00:00.000Z");
  const web = makeWebHandler({
    dataDir,
    now: () => currentTime,
    ...overrides,
  });
  const request = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await web.handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    return { status: res.status, json };
  };
  return {
    web,
    post: (path: string, body: unknown, headers?: Record<string, string>) =>
      request("POST", path, body, headers),
    get: (path: string, headers?: Record<string, string>) =>
      request("GET", path, undefined, headers),
    advanceDays: (days: number) => {
      currentTime = new Date(currentTime.getTime() + days * MS_PER_DAY);
    },
    dispose: () => web.dispose(),
  };
};

const planned = (name: string) => {
  const plan = Path.join(planDir, `${name}.txt`);
  Fs.writeFileSync(plan, "");
  const source = `import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
test("planned", () => {
  const left = readFileSync(${JSON.stringify(plan)}, "utf8");
  writeFileSync(${JSON.stringify(plan)}, left.slice(1));
  expect(left[0] ?? "p").toBe("p");
});
`;
  return {
    source,
    set: (steps: string) => Fs.writeFileSync(plan, steps),
    left: () => Fs.readFileSync(plan, "utf8"),
  };
};

const steady = `import { expect, test } from "bun:test";\ntest("steady", () => expect(1).toBe(1));\n`;

test("config defaults match D7 thresholds and accept env overrides", () => {
  const defaults = defaultTestfafConfig();
  expect(defaults.quarantineExitPasses).toBe(30);
  expect(defaults.quarantineExitHashes).toBe(5);
  expect(defaults.quarantineReentryWindowDays).toBe(14);
  expect(defaults.quarantineTtlDays).toBe(30);
  expect(defaults.quarantineBudgetRatio).toBe(0.05);
  expect(defaults.quarantineEjectFailures).toBe(20);

  const prev = {
    passes: process.env.TESTFAF_QUARANTINE_EXIT_PASSES,
    hashes: process.env.TESTFAF_QUARANTINE_EXIT_HASHES,
    reentry: process.env.TESTFAF_QUARANTINE_REENTRY_WINDOW_DAYS,
    ttl: process.env.TESTFAF_QUARANTINE_TTL_DAYS,
    budget: process.env.TESTFAF_QUARANTINE_BUDGET_RATIO,
    eject: process.env.TESTFAF_QUARANTINE_EJECT_FAILURES,
  };
  try {
    process.env.TESTFAF_QUARANTINE_EXIT_PASSES = "12";
    process.env.TESTFAF_QUARANTINE_EXIT_HASHES = "3";
    process.env.TESTFAF_QUARANTINE_REENTRY_WINDOW_DAYS = "7";
    process.env.TESTFAF_QUARANTINE_TTL_DAYS = "15";
    process.env.TESTFAF_QUARANTINE_BUDGET_RATIO = "0.1";
    process.env.TESTFAF_QUARANTINE_EJECT_FAILURES = "5";
    const overridden = defaultTestfafConfig();
    expect(overridden.quarantineExitPasses).toBe(12);
    expect(overridden.quarantineExitHashes).toBe(3);
    expect(overridden.quarantineReentryWindowDays).toBe(7);
    expect(overridden.quarantineTtlDays).toBe(15);
    expect(overridden.quarantineBudgetRatio).toBe(0.1);
    expect(overridden.quarantineEjectFailures).toBe(5);
  } finally {
    for (const [k, v] of Object.entries({
      TESTFAF_QUARANTINE_EXIT_PASSES: prev.passes,
      TESTFAF_QUARANTINE_EXIT_HASHES: prev.hashes,
      TESTFAF_QUARANTINE_REENTRY_WINDOW_DAYS: prev.reentry,
      TESTFAF_QUARANTINE_TTL_DAYS: prev.ttl,
      TESTFAF_QUARANTINE_BUDGET_RATIO: prev.budget,
      TESTFAF_QUARANTINE_EJECT_FAILURES: prev.eject,
    })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("auto-exit requires M consecutive passes across >= D distinct hashes, and a flip within 14 days re-quarantines with a higher bar", async () => {
  const h = makeHarness({
    quarantineExitPasses: 4,
    quarantineExitHashes: 2,
    quarantineReentryWindowDays: 14,
  });
  try {
    const t = planned("auto-exit");
    const { json: up } = await h.post("/v0/upload_test", {
      repo: "acme/auto-exit",
      runner: "bun",
      files: {
        "package.json": "{}",
        "flaky.test.ts": t.source,
        "good.test.ts": steady,
        "notes.txt": "v0\n",
      },
    });
    const ws = up.workspaceId;

    // Quarantine flaky.test.ts
    const q = await h.post(`/v0/workspaces/${ws}/quarantine`, {
      file: "flaky.test.ts",
      reason: "flaky timing",
      owner: "@alice",
    });
    expect(q.status).toBe(200);
    expect(q.json.status).toBe("active");
    expect(q.json.requiredPasses).toBe(4);
    expect(q.json.requiredHashes).toBe(2);

    // 4 consecutive passes on the SAME hash (only 1 distinct hash < 2) -> must NOT exit yet.
    for (let i = 0; i < 4; i++) {
      t.set("p");
      const r = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
      expect(r.json.ok).toBe(true);
    }
    const listStillActive = await h.get(`/v0/workspaces/${ws}/quarantine`);
    expect(listStillActive.json.entries[0].status).toBe("active");
    expect(listStillActive.json.entries[0].consecutivePasses).toBe(4);
    expect(listStillActive.json.entries[0].distinctPassHashes).toBe(1);

    // Change an unrelated file so we get a 2nd distinct snapshot hash -> now 5 passes >= 4 across 2 hashes >= 2 => auto-exit!
    await h.post("/v0/modify_test", { workspaceId: ws, files: { "notes.txt": "v1\n" } });
    t.set("p");
    const exitRun = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    expect(exitRun.json.ok).toBe(true);
    const exitedOutcome = exitRun.json.quarantined.find((e: any) => e.file === "flaky.test.ts");
    expect(exitedOutcome.status).toBe("exited");

    const listExited = await h.get(`/v0/workspaces/${ws}/quarantine`);
    expect(listExited.json.entries[0].status).toBe("exited");
    expect(listExited.json.entries[0].exitedAt).toBeDefined();

    // Advance 5 days (within 14-day window) and trigger a flip (parent is green -> doubtful red -> fail then pass).
    h.advanceDays(5);
    await h.post("/v0/modify_test", { workspaceId: ws, files: { "notes.txt": "v2\n" } });
    t.set("fp");
    const flipRun = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    const flakyShard = flipRun.json.shards.find((s: any) => s.files.includes("flaky.test.ts"));
    expect(flakyShard.flakeStatus).toBe("flaky");

    // Entry should be automatically re-quarantined with a higher bar (2x: 8 passes across >= 4 hashes).
    const listReentered = await h.get(`/v0/workspaces/${ws}/quarantine`);
    const entry = listReentered.json.entries[0];
    expect(entry.status).toBe("active");
    expect(entry.reentryCount).toBe(1);
    expect(entry.requiredPasses).toBe(8);
    expect(entry.requiredHashes).toBe(4);
    expect(entry.owner).toBe("@alice");
  } finally {
    await h.dispose();
  }
});

test("each entry has owner (from CODEOWNERS) and age; hard TTL expires and requires admin to fix, delete, or re-quarantine with a new reason", async () => {
  const h = makeHarness({
    apiToken: "agent-secret",
    adminToken: "admin-secret",
    quarantineTtlDays: 30,
  });
  const agentHeaders = { authorization: "Bearer agent-secret" };
  const adminHeaders = { authorization: "Bearer admin-secret" };
  try {
    const t = planned("ttl");
    const { json: up } = await h.post(
      "/v0/upload_test",
      {
        repo: "acme/ttl",
        runner: "bun",
        files: {
          "package.json": "{}",
          ".github/CODEOWNERS": "* @default-team\nflaky.test.ts @flake-owners\n",
          "flaky.test.ts": t.source,
          "good.test.ts": steady,
        },
      },
      agentHeaders,
    );
    const ws = up.workspaceId;

    // Agent token is refused when trying to quarantine.
    const refused = await h.post(
      `/v0/workspaces/${ws}/quarantine`,
      { file: "flaky.test.ts", reason: "agent trying to silence test" },
      agentHeaders,
    );
    expect(refused.status).toBe(403);

    // Admin token succeeds; owner is resolved from CODEOWNERS.
    const created = await h.post(
      `/v0/workspaces/${ws}/quarantine`,
      { file: "flaky.test.ts", reason: "network flake #123" },
      adminHeaders,
    );
    expect(created.status).toBe(200);
    expect(created.json.owner).toBe("@flake-owners");
    expect(created.json.ageDays).toBe(0);

    // Day 10: still active, failure does not block ok.
    h.advanceDays(10);
    t.set("f");
    const day10 = await h.post(
      "/v0/run_test",
      { workspaceId: ws, noCache: true, shards: 2 },
      agentHeaders,
    );
    expect(day10.json.ok).toBe(true);
    const q10 = day10.json.quarantined.find((e: any) => e.file === "flaky.test.ts");
    expect(q10.status).toBe("active");
    expect(q10.blocking).toBe(false);
    expect(q10.ageDays).toBe(10);
    expect(q10.owner).toBe("@flake-owners");

    // Day 31 (past 30-day hard TTL): expires, never renews silently, and blocks ok again!
    h.advanceDays(21);
    t.set("f");
    const day31 = await h.post(
      "/v0/run_test",
      { workspaceId: ws, noCache: true, shards: 2 },
      agentHeaders,
    );
    expect(day31.json.ok).toBe(false);
    const q31 = day31.json.quarantined.find((e: any) => e.file === "flaky.test.ts");
    expect(q31.status).toBe("expired");
    expect(q31.blocking).toBe(true);
    expect(q31.ageDays).toBe(31);

    // Re-quarantining an expired entry with the SAME reason is rejected.
    const sameReason = await h.post(
      `/v0/workspaces/${ws}/quarantine`,
      { file: "flaky.test.ts", reason: "network flake #123" },
      adminHeaders,
    );
    expect(sameReason.status).toBe(400);

    // Re-quarantining with a NEW reason succeeds and resets status & TTL.
    const newReason = await h.post(
      `/v0/workspaces/${ws}/quarantine`,
      { file: "flaky.test.ts", reason: "upstream retry fix tracked in #456" },
      adminHeaders,
    );
    expect(newReason.status).toBe(200);
    expect(newReason.json.status).toBe("active");
    expect(newReason.json.ageDays).toBe(0);

    // Admin can also delete/unquarantine; agent cannot.
    const unqRefused = await h.post(
      `/v0/workspaces/${ws}/unquarantine`,
      { file: "flaky.test.ts" },
      agentHeaders,
    );
    expect(unqRefused.status).toBe(403);
    const unqOk = await h.post(
      `/v0/workspaces/${ws}/unquarantine`,
      { file: "flaky.test.ts" },
      adminHeaders,
    );
    expect(unqOk.status).toBe(200);
    expect(unqOk.json.removed).toBe(true);
  } finally {
    await h.dispose();
  }
});

test("quarantine budget (default 5%) produces a top-level warning on run_test only when exceeded", async () => {
  const h = makeHarness();
  try {
    // 20 test files: 1 quarantined = 5.0% (within budget), 2 quarantined = 10.0% (over budget).
    const files: Record<string, string> = { "package.json": "{}" };
    for (let i = 1; i <= 20; i++) files[`t${i}.test.ts`] = steady;
    const { json: up } = await h.post("/v0/upload_test", {
      repo: "acme/budget",
      runner: "bun",
      files,
    });
    const ws = up.workspaceId;

    await h.post(`/v0/workspaces/${ws}/quarantine`, {
      file: "t1.test.ts",
      reason: "flake 1",
    });
    const within = await h.post("/v0/run_test", { workspaceId: ws, shards: 4 });
    expect(within.json.ok).toBe(true);
    expect(within.json.warnings).toBeUndefined();

    await h.post(`/v0/workspaces/${ws}/quarantine`, {
      file: "t2.test.ts",
      reason: "flake 2",
    });
    const exceeded = await h.post("/v0/run_test", { workspaceId: ws, shards: 4 });
    expect(exceeded.json.ok).toBe(true);
    expect(exceeded.json.warnings).toBeDefined();
    expect(exceeded.json.warnings.some((w: string) => /quarantine budget exceeded/i.test(w))).toBe(true);
    expect(exceeded.json.warnings.some((w: string) => w.includes("2/20"))).toBe(true);
  } finally {
    await h.dispose();
  }
});

test("after 20 straight failures a quarantined file is ejected to failing so it blocks again", async () => {
  const h = makeHarness(); // uses default quarantineEjectFailures = 20
  try {
    const t = planned("eject");
    const { json: up } = await h.post("/v0/upload_test", {
      repo: "acme/eject",
      runner: "bun",
      files: {
        "package.json": "{}",
        "broken.test.ts": t.source,
        "good.test.ts": steady,
      },
    });
    const ws = up.workspaceId;

    await h.post(`/v0/workspaces/${ws}/quarantine`, {
      file: "broken.test.ts",
      reason: "thought it was flaky",
      owner: "@bob",
    });

    // Failures 1..19 stay quarantined and non-blocking.
    for (let i = 1; i <= 19; i++) {
      t.set("fff");
      const r = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
      expect(r.json.ok).toBe(true);
      const q = r.json.quarantined.find((e: any) => e.file === "broken.test.ts");
      expect(q.status).toBe("active");
      expect(q.blocking).toBe(false);
      expect(q.consecutiveFailures).toBe(i);
    }

    // 20th straight failure ejects the file to failing -> blocks ok again!
    t.set("fff");
    const run20 = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    expect(run20.json.ok).toBe(false);
    const q20 = run20.json.quarantined.find((e: any) => e.file === "broken.test.ts");
    expect(q20.status).toBe("ejected");
    expect(q20.blocking).toBe(true);
    expect(q20.consecutiveFailures).toBe(20);
  } finally {
    await h.dispose();
  }
});

test("a quarantined file blocks again when the revision changes touch it or its import closure", async () => {
  const h = makeHarness();
  try {
    const t = planned("touched");
    const testWithImport = `import { val } from "./src/helper.ts";\n${t.source}`;
    const { json: up } = await h.post("/v0/upload_test", {
      repo: "acme/touched",
      runner: "bun",
      files: {
        "package.json": "{}",
        "src/helper.ts": "export const val = 1;\n",
        "flaky.test.ts": testWithImport,
        "good.test.ts": steady,
      },
    });
    const ws = up.workspaceId;

    await h.post(`/v0/workspaces/${ws}/quarantine`, {
      file: "flaky.test.ts",
      reason: "flaky",
    });

    // Touching an imported source file makes the quarantined test block on that revision.
    await h.post("/v0/modify_test", {
      workspaceId: ws,
      files: { "src/helper.ts": "export const val = 2;\n" },
    });
    t.set("f");
    const run = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    expect(run.json.ok).toBe(false);
    const q = run.json.quarantined.find((e: any) => e.file === "flaky.test.ts");
    expect(q.status).toBe("active");
    expect(q.blocking).toBe(true);
  } finally {
    await h.dispose();
  }
});

test("a flip resets consecutivePasses and consecutiveFailures, and a flip after 14 days of exit does not re-quarantine", async () => {
  const h = makeHarness({
    quarantineExitPasses: 2,
    quarantineExitHashes: 2,
    quarantineReentryWindowDays: 14,
    quarantineEjectFailures: 3,
  });
  try {
    const t = planned("edge-flips");
    const { json: up } = await h.post("/v0/upload_test", {
      repo: "acme/edge-flips",
      runner: "bun",
      files: {
        "package.json": "{}",
        "flaky.test.ts": t.source,
        "good.test.ts": steady,
        "notes.txt": "v0\n",
      },
    });
    const ws = up.workspaceId;

    // Make parent green so doubtful reds rerun.
    t.set("p");
    expect((await h.post("/v0/run_test", { workspaceId: ws, shards: 2 })).json.ok).toBe(true);

    await h.post(`/v0/workspaces/${ws}/quarantine`, {
      file: "flaky.test.ts",
      reason: "intermittent",
    });

    // 2 straight failures (just below eject=3), then a flaky flip (fail->pass) resets consecutiveFailures to 0!
    await h.post("/v0/modify_test", { workspaceId: ws, files: { "notes.txt": "v1\n" } });
    for (let i = 0; i < 2; i++) {
      t.set("fff");
      const r = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
      expect(r.json.ok).toBe(true);
      expect(r.json.quarantined[0].consecutiveFailures).toBe(i + 1);
    }
    t.set("fp");
    const flakyRun = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    expect(flakyRun.json.ok).toBe(true);
    expect(flakyRun.json.quarantined[0].status).toBe("active");
    expect(flakyRun.json.quarantined[0].consecutiveFailures).toBe(0);
    expect(flakyRun.json.quarantined[0].consecutivePasses).toBe(0);

    // Now pass across 2 distinct hashes -> auto-exits.
    t.set("p");
    await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    await h.post("/v0/modify_test", { workspaceId: ws, files: { "notes.txt": "v2\n" } });
    t.set("p");
    const exited = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    expect(exited.json.quarantined[0].status).toBe("exited");

    // Advance 15 days (> 14-day window) and flip -> stays exited (no automatic re-quarantine).
    h.advanceDays(15);
    await h.post("/v0/modify_test", { workspaceId: ws, files: { "notes.txt": "v3\n" } });
    t.set("fp");
    const lateFlip = await h.post("/v0/run_test", { workspaceId: ws, noCache: true, shards: 2 });
    expect(lateFlip.json.ok).toBe(false);
    const list = await h.get(`/v0/workspaces/${ws}/quarantine`);
    expect(list.json.entries[0].status).toBe("exited");
    expect(list.json.entries[0].reentryCount).toBe(0);
  } finally {
    await h.dispose();
  }
});

