import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { defaultTestfafConfig } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-quarantine-"));
const planDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-quarantine-plan-"));

const API_TOKEN = "agent-api-token";
const ADMIN_TOKEN = "human-admin-token";

const web = makeWebHandler({
  dataDir,
  apiToken: API_TOKEN,
  adminToken: ADMIN_TOKEN,
});

afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
  Fs.rmSync(planDir, { recursive: true, force: true });
});

const req = async (
  method: string,
  path: string,
  body?: unknown,
  token: string | null = API_TOKEN,
) => {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await web.handler(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as any) : null };
};

const planned = (name: string, extraImport = "") => {
  const plan = Path.join(planDir, `${name}.txt`);
  Fs.writeFileSync(plan, "");
  const source = `${extraImport}import { expect, test } from "bun:test";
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

test("config defaults and env overrides for quarantine thresholds", () => {
  const defaults = defaultTestfafConfig();
  expect(defaults.adminToken).toBe("");
  expect(defaults.quarantineFlipThreshold).toBe(2);
  expect(defaults.quarantineFlipWindowDays).toBe(7);
  expect(defaults.quarantineExitPasses).toBe(30);
  expect(defaults.quarantineExitHashes).toBe(5);
  expect(defaults.quarantineTtlDays).toBe(30);
  expect(defaults.quarantineBudgetRatio).toBe(0.05);

  const prev = {
    TESTFAF_ADMIN_TOKEN: process.env.TESTFAF_ADMIN_TOKEN,
    TESTFAF_QUARANTINE_FLIPS: process.env.TESTFAF_QUARANTINE_FLIPS,
    TESTFAF_QUARANTINE_WINDOW_DAYS: process.env.TESTFAF_QUARANTINE_WINDOW_DAYS,
    TESTFAF_QUARANTINE_EXIT_PASSES: process.env.TESTFAF_QUARANTINE_EXIT_PASSES,
    TESTFAF_QUARANTINE_EXIT_HASHES: process.env.TESTFAF_QUARANTINE_EXIT_HASHES,
    TESTFAF_QUARANTINE_TTL_DAYS: process.env.TESTFAF_QUARANTINE_TTL_DAYS,
    TESTFAF_QUARANTINE_BUDGET_RATIO: process.env.TESTFAF_QUARANTINE_BUDGET_RATIO,
  };
  try {
    process.env.TESTFAF_ADMIN_TOKEN = "env-admin";
    process.env.TESTFAF_QUARANTINE_FLIPS = "4";
    process.env.TESTFAF_QUARANTINE_WINDOW_DAYS = "14";
    process.env.TESTFAF_QUARANTINE_EXIT_PASSES = "50";
    process.env.TESTFAF_QUARANTINE_EXIT_HASHES = "10";
    process.env.TESTFAF_QUARANTINE_TTL_DAYS = "60";
    process.env.TESTFAF_QUARANTINE_BUDGET_RATIO = "0.1";
    const fromEnv = defaultTestfafConfig();
    expect(fromEnv.adminToken).toBe("env-admin");
    expect(fromEnv.quarantineFlipThreshold).toBe(4);
    expect(fromEnv.quarantineFlipWindowDays).toBe(14);
    expect(fromEnv.quarantineExitPasses).toBe(50);
    expect(fromEnv.quarantineExitHashes).toBe(10);
    expect(fromEnv.quarantineTtlDays).toBe(60);
    expect(fromEnv.quarantineBudgetRatio).toBe(0.1);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("TESTFAF_ADMIN_TOKEN gates quarantine/unquarantine; TESTFAF_API_TOKEN is refused", async () => {
  const payload = {
    repoId: "acme/auth",
    runner: "bun",
    file: "flaky.test.ts",
    reason: "flaky socket race",
  };

  // Agent API token is refused (403)
  const agentAdd = await req("POST", "/v0/quarantine", payload, API_TOKEN);
  expect(agentAdd.status).toBe(403);

  // Missing token is refused (401)
  const noAuthAdd = await req("POST", "/v0/quarantine", payload, null);
  expect(noAuthAdd.status).toBe(401);

  // Admin token succeeds
  const adminAdd = await req("POST", "/v0/quarantine", payload, ADMIN_TOKEN);
  expect(adminAdd.status).toBe(200);
  expect(adminAdd.json.status).toBe("quarantined");
  expect(adminAdd.json.reason).toBe("flaky socket race");
  expect(adminAdd.json.expiresAt).toBeTruthy();

  // Empty reason is rejected (400)
  const emptyReason = await req("POST", "/v0/quarantine", { ...payload, reason: "   " }, ADMIN_TOKEN);
  expect(emptyReason.status).toBe(400);

  // Agent can read quarantine list
  const list = await req("GET", "/v0/quarantine?repoId=acme/auth", undefined, API_TOKEN);
  expect(list.status).toBe(200);
  expect(list.json.entries).toHaveLength(1);
  expect(list.json.entries[0].file).toBe("flaky.test.ts");

  // Agent cannot unquarantine (403)
  const agentDel = await req(
    "POST",
    "/v0/unquarantine",
    { repoId: "acme/auth", runner: "bun", file: "flaky.test.ts", reason: "trying to bypass" },
    API_TOKEN,
  );
  expect(agentDel.status).toBe(403);

  // Admin can unquarantine
  const adminDel = await req(
    "POST",
    "/v0/unquarantine",
    { repoId: "acme/auth", runner: "bun", file: "flaky.test.ts", reason: "fixed in PR #99" },
    ADMIN_TOKEN,
  );
  expect(adminDel.status).toBe(200);
  expect(adminDel.json.unquarantined).toBe(true);

  const afterDel = await req("GET", "/v0/quarantine?repoId=acme/auth", undefined, API_TOKEN);
  expect(afterDel.json.entries).toHaveLength(0);
});

test("quarantine mutation is refused when TESTFAF_ADMIN_TOKEN is not configured", async () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-no-admin-"));
  const noAdmin = makeWebHandler({ dataDir: dir });
  try {
    const res = await noAdmin.handler(
      new Request("http://localhost/v0/quarantine", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repoId: "acme/no-admin",
          runner: "bun",
          file: "a.test.ts",
          reason: "flaky",
        }),
      }),
    );
    expect(res.status).toBe(403);
  } finally {
    await noAdmin.dispose();
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("system auto-proposes quarantine after K=2 flips on the same hash within 7 days", async () => {
  const t = planned("autopropose");
  const repo = "acme/autopropose";
  const up = await req("POST", "/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "flaky.test.ts": t.source, "steady.test.ts": steady },
  });
  const { workspaceId } = up.json;

  // Run 1: fail (no flip yet)
  t.set("f");
  const r1 = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(r1.json.ok).toBe(false);

  // Run 2 (same hash): pass -> flip #1
  t.set("p");
  const r2 = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(r2.json.ok).toBe(true);

  const after1 = await req("GET", `/v0/quarantine?repoId=${encodeURIComponent(repo)}`);
  expect(after1.json.entries).toHaveLength(0);

  // Run 3 (same hash): fail then pass (auto-rerun because it has flake history) -> flip #2 -> auto-proposed!
  t.set("fp");
  const r3 = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(r3.json.ok).toBe(false);

  const after2 = await req("GET", `/v0/quarantine?repoId=${encodeURIComponent(repo)}`);
  expect(after2.json.entries).toHaveLength(1);
  expect(after2.json.entries[0].file).toBe("flaky.test.ts");
  expect(after2.json.entries[0].status).toBe("proposed");
  expect(after2.json.entries[0].evidenceRunIds.length).toBeGreaterThanOrEqual(2);

  // A proposed (not yet admin-approved) file still blocks ok
  t.set("fff");
  const r4 = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(r4.json.ok).toBe(false);
  expect(r4.json.quarantined).toBeUndefined();
});

test("quarantined file still runs, reports under quarantined[], and is excluded from ok", async () => {
  const t = planned("nonblocking", `import { val } from "./src/dep.ts";\n`);
  const repo = "acme/nonblocking";
  const up = await req("POST", "/v0/upload_test", {
    repo,
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/dep.ts": "export const val = 1;\n",
      "src/other.ts": "export const other = 1;\n",
      "flaky.test.ts": t.source,
      "steady.test.ts": steady,
    },
  });
  const { workspaceId } = up.json;

  // Admin quarantines flaky.test.ts
  const q = await req(
    "POST",
    "/v0/quarantine",
    { repoId: repo, runner: "bun", file: "flaky.test.ts", reason: "known timing flake" },
    ADMIN_TOKEN,
  );
  expect(q.status).toBe(200);

  // Run where flaky.test.ts fails and steady.test.ts passes: flaky STILL RUNS, ok is true!
  t.set("f");
  const run = await req("POST", "/v0/run_test", { workspaceId, shards: 1, noCache: true });
  expect(run.status).toBe(200);
  // Prove flaky.test.ts actually executed (consumed "f" from its plan)
  expect(t.left()).toBe("");
  expect(run.json.ok).toBe(true);
  expect(run.json.quarantined).toHaveLength(1);
  expect(run.json.quarantined[0]).toMatchObject({
    file: "flaky.test.ts",
    runner: "bun",
    ok: false,
    blocking: false,
    reason: "known timing flake",
  });
  expect(run.json.suites[0].quarantined).toHaveLength(1);

  // Modify an UNRELATED file: flaky.test.ts still does not block
  await req("POST", "/v0/modify_test", {
    workspaceId,
    files: { "src/other.ts": "export const other = 2;\n" },
  });
  t.set("fff");
  const unrelatedRun = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(unrelatedRun.json.ok).toBe(true);
  expect(unrelatedRun.json.quarantined[0].blocking).toBe(false);
  expect(unrelatedRun.json.quarantined[0].ok).toBe(false);
});

test("quarantined file blocks again when changed files touch it or its import closure", async () => {
  const t = planned("blocking", `import { helper } from "./src/helper.ts";\n`);
  const repo = "acme/blocking";
  const up = await req("POST", "/v0/upload_test", {
    repo,
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/leaf.ts": "export const leaf = 1;\n",
      "src/helper.ts": `import { leaf } from "./leaf.ts";\nexport const helper = leaf;\n`,
      "flaky.test.ts": t.source,
      "steady.test.ts": steady,
    },
  });
  const { workspaceId } = up.json;

  await req(
    "POST",
    "/v0/quarantine",
    { repoId: repo, runner: "bun", file: "flaky.test.ts", reason: "known flake" },
    ADMIN_TOKEN,
  );

  // Touch a transitive import (src/leaf.ts -> src/helper.ts -> flaky.test.ts): blocks!
  await req("POST", "/v0/modify_test", {
    workspaceId,
    files: { "src/leaf.ts": "export const leaf = 2;\n" },
  });
  t.set("fff");
  const closureRun = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(closureRun.json.ok).toBe(false);
  expect(closureRun.json.quarantined).toHaveLength(1);
  expect(closureRun.json.quarantined[0].blocking).toBe(true);
  expect(closureRun.json.quarantined[0].blockedBy).toEqual(["src/leaf.ts"]);

  // Touch flaky.test.ts directly: blocks!
  await req("POST", "/v0/modify_test", {
    workspaceId,
    files: { "flaky.test.ts": `${t.source}// touched\n` },
  });
  t.set("fff");
  const directRun = await req("POST", "/v0/run_test", { workspaceId, noCache: true });
  expect(directRun.json.ok).toBe(false);
  expect(directRun.json.quarantined[0].blocking).toBe(true);
  expect(directRun.json.quarantined[0].blockedBy).toEqual(["flaky.test.ts"]);
});

test("quarantine automatically exits after M consecutive passes across D distinct hashes", async () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-quarantine-exit-"));
  const custom = makeWebHandler({
    dataDir: dir,
    adminToken: ADMIN_TOKEN,
    quarantineExitPasses: 2,
    quarantineExitHashes: 2,
  });
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await custom.handler(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    const repo = "acme/exit";
    const up = await call("POST", "/v0/upload_test", {
      repo,
      runner: "bun",
      files: { "package.json": "{}", "src/a.ts": "export const a = 1;\n", "flaky.test.ts": steady },
    });
    const { workspaceId } = up.json;
    await call(
      "POST",
      "/v0/quarantine",
      { repoId: repo, runner: "bun", file: "flaky.test.ts", reason: "temporary flake" },
      ADMIN_TOKEN,
    );

    // Pass 1 on hash 1: still quarantined (1/2 passes, 1/2 hashes)
    const r1 = await call("POST", "/v0/run_test", { workspaceId, noCache: true });
    expect(r1.json.ok).toBe(true);
    expect(r1.json.quarantined).toHaveLength(1);
    const mid = await call("GET", `/v0/quarantine?repoId=${encodeURIComponent(repo)}`);
    expect(mid.json.entries).toHaveLength(1);
    expect(mid.json.entries[0].consecutivePasses).toBe(1);
    expect(mid.json.entries[0].passHashCount).toBe(1);

    // Pass 2 on hash 2 (unrelated file change -> new snapshotHash): exits quarantine!
    await call("POST", "/v0/modify_test", { workspaceId, files: { "src/a.ts": "export const a = 2;\n" } });
    const r2 = await call("POST", "/v0/run_test", { workspaceId, noCache: true });
    expect(r2.json.ok).toBe(true);
    const after = await call("GET", `/v0/quarantine?repoId=${encodeURIComponent(repo)}`);
    expect(after.json.entries).toHaveLength(0);
  } finally {
    await custom.dispose();
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quarantine outlives workspace deletion via repoId", async () => {
  const t = planned("outlive");
  const repo = "acme/outlive";
  const up1 = await req("POST", "/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "flaky.test.ts": t.source, "steady.test.ts": steady },
  });
  await req(
    "POST",
    "/v0/quarantine",
    { repoId: repo, runner: "bun", file: "flaky.test.ts", reason: "persists across uploads" },
    ADMIN_TOKEN,
  );
  await req("DELETE", `/v0/workspaces/${up1.json.workspaceId}`);

  // Fresh upload of same repo still honors quarantine
  const up2 = await req("POST", "/v0/upload_test", {
    repo,
    runner: "bun",
    files: { "package.json": "{}", "flaky.test.ts": t.source, "steady.test.ts": steady },
  });
  t.set("f");
  const run = await req("POST", "/v0/run_test", { workspaceId: up2.json.workspaceId, noCache: true });
  expect(run.json.ok).toBe(true);
  expect(run.json.quarantined).toHaveLength(1);
  expect(run.json.quarantined[0].file).toBe("flaky.test.ts");
});

test("CLI quarantine add/list/remove enforces TESTFAF_ADMIN_TOKEN", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => web.handler(r),
  });
  const cliPath = Path.resolve(import.meta.dir, "..", "src/cli.ts");
  const runCli = async (cliArgs: Array<string>, env: Record<string, string> = {}) => {
    const proc = Bun.spawn(["bun", "run", cliPath, ...cliArgs], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TESTFAF_API_TOKEN: "", TESTFAF_ADMIN_TOKEN: "", ...env },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  };
  const url = `http://127.0.0.1:${server.port}`;
  try {
    // Agent token is refused
    const denied = await runCli(
      [
        "quarantine",
        "add",
        "--url",
        url,
        "--repo",
        "acme/cli",
        "--runner",
        "bun",
        "--file",
        "flaky.test.ts",
        "--reason",
        "cli test",
      ],
      { TESTFAF_ADMIN_TOKEN: API_TOKEN },
    );
    expect(denied.exitCode).toBe(1);
    expect(denied.stderr).toContain("403");

    // Admin token succeeds
    const added = await runCli(
      [
        "quarantine",
        "add",
        "--url",
        url,
        "--repo",
        "acme/cli",
        "--runner",
        "bun",
        "--file",
        "flaky.test.ts",
        "--reason",
        "cli test",
      ],
      { TESTFAF_ADMIN_TOKEN: ADMIN_TOKEN },
    );
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(added.stdout).status).toBe("quarantined");

    // List with API token works
    const listed = await runCli(["quarantine", "list", "--url", url, "--repo", "acme/cli"], {
      TESTFAF_API_TOKEN: API_TOKEN,
    });
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout).entries).toHaveLength(1);

    // Remove with admin token succeeds
    const removed = await runCli(
      [
        "quarantine",
        "remove",
        "--url",
        url,
        "--repo",
        "acme/cli",
        "--runner",
        "bun",
        "--file",
        "flaky.test.ts",
        "--reason",
        "fixed",
      ],
      { TESTFAF_ADMIN_TOKEN: ADMIN_TOKEN },
    );
    expect(removed.exitCode).toBe(0);
    expect(JSON.parse(removed.stdout).unquarantined).toBe(true);
  } finally {
    server.stop(true);
  }
});
