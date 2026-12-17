import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeHostedHandler } from "../src/hosted/server.ts";
import { QuotaExceededError, TENANT_IDLE_MS, TenantPool } from "../src/hosted/tenant-pool.ts";
import type { CloudflareSandboxPayload } from "../src/sandbox/cloudflare.ts";
import { buildShardScript, SETUP_FAILED } from "../src/sandbox/shard-script.ts";

const TOKEN = "runner-token-for-tests-0123456789";
const A = "acct_aaaaaaaaaaaa";
const B = "acct_bbbbbbbbbbbb";

let root: string;
let worker: ReturnType<typeof Bun.serve>;
let hosted: ReturnType<typeof makeHostedHandler>;
let payloads: Array<CloudflareSandboxPayload> = [];
let delayMs = 0;

/** Runs the same script as deploy/cloudflare/worker.ts, one directory per container. */
const runLikeWorker = async (p: CloudflareSandboxPayload) => {
  const container = Path.join(root, "containers", `${p.tenant}-${p.slot}`);
  Fs.mkdirSync(container, { recursive: true });
  const proc = Bun.spawn(["/bin/bash", "-c", buildShardScript({ ...p, workDir: `${container}/shard` })], {
    stdin: new Blob([p.files.map((f) => `${f.path}\t${f.contentBase64}\n`).join("")]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr, durationMs: 5, timedOut: false, infraError: exitCode === SETUP_FAILED };
};

beforeAll(() => {
  root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-hosted-"));
  worker = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = (await req.json()) as CloudflareSandboxPayload;
      payloads.push(p);
      if (delayMs) await Bun.sleep(delayMs);
      return Response.json(await runLikeWorker(p));
    },
  });
  hosted = makeHostedHandler({
    token: TOKEN,
    dataDir: Path.join(root, "data"),
    plans: { pro: { shards: 2, monthlySeconds: 1e6 }, tiny: { shards: 1, monthlySeconds: 1 } },
    config: { cloudflareSandboxUrl: `http://127.0.0.1:${worker.port}` },
    keepAliveMs: 150,
  });
});

afterAll(async () => {
  await hosted.dispose();
  worker.stop(true);
  Fs.rmSync(root, { recursive: true, force: true });
});

const call = (account: string, method: string, path: string, body?: unknown, plan = "pro", token = TOKEN) =>
  hosted.fetch(
    new Request(`http://runner${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-testfaf-account-id": account,
        "x-testfaf-plan": plan,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
const upload = async (account: string, body: unknown, plan?: string) =>
  (await (await call(account, "POST", "/v0/upload_test", body, plan)).json()) as { workspaceId: string };

const passing = `import { test, expect } from "bun:test"; test("ok", () => expect(1).toBe(1));`;

describe("hosted runner", () => {
  test("rejects bad tokens, malformed accounts and unknown plans", async () => {
    expect((await call(A, "GET", "/v0/workspaces", undefined, "pro", "wrong")).status).toBe(401);
    expect((await call("acct_../../etc", "GET", "/v0/workspaces")).status).toBe(400);
    expect((await call(A, "GET", "/v0/workspaces", undefined, "constructor")).status).toBe(400);
  });

  test("a customer cannot see, run or delete another customer's workspace", async () => {
    const { workspaceId } = await upload(A, { files: { "a.test.ts": passing } });
    expect((await call(B, "GET", `/v0/workspaces/${workspaceId}`)).status).toBe(404);
    expect((await call(B, "POST", "/v0/run_test", { workspaceId })).status).toBe(404);
    expect((await call(B, "DELETE", `/v0/workspaces/${workspaceId}`)).status).toBe(404);
    expect(await (await call(B, "GET", "/v0/workspaces")).json()).toEqual({ workspaces: [] });
    expect((await call(A, "GET", `/v0/workspaces/${workspaceId}`)).status).toBe(200);
  });

  test("refuses server paths and unsafe git sources, over HTTP and MCP", async () => {
    for (const bad of [
      { sourceDir: "/etc" },
      { gitUrl: "file:///etc" },
      { gitUrl: "ext::sh -c id" },
      { gitUrl: "https://127.0.0.1/x/y" },
      { gitUrl: "https://github.com@evil.example/x/y" },
      { gitUrl: "https://github.com/a/b", ref: "--upload-pack=id" },
    ]) {
      expect((await call(A, "POST", "/v0/upload_test", bad)).status).toBe(400);
    }
    const rpc = (await (
      await call(A, "POST", "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "upload_test", arguments: { sourceDir: "/etc" } },
      })
    ).json()) as { result: { isError?: boolean } };
    expect(rpc.result.isError).toBe(true);
  });

  test("a patch cannot plant a symlink and then write through it", async () => {
    const outside = Path.join(root, "outside");
    Fs.mkdirSync(outside);
    const { workspaceId } = await upload(A, { files: { "a.test.ts": passing } });
    const patch = `diff --git a/link b/link\nnew file mode 120000\nindex 0000000..1111111\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+${outside}\n\\ No newline at end of file\n`;
    const res = await call(A, "POST", "/v0/modify_test", { workspaceId, patch, files: { "link/pwned": "x" } });
    expect(res.status).toBe(200);
    expect(Fs.readdirSync(outside)).toEqual([]);
  });

  test("always runs on Cloudflare in the customer's own containers, even if asked for 'process'", async () => {
    payloads = [];
    const ids = await Promise.all([A, B].map((x) => upload(x, { files: { "a.test.ts": passing } })));
    const runs = await Promise.all(
      [A, B].map(async (x, i) => {
        const r = await call(x, "POST", "/v0/run_test", {
          workspaceId: ids[i]!.workspaceId,
          isolation: "process",
          noCache: true,
        });
        return (await r.json()) as { ok: boolean; isolation: string };
      }),
    );
    expect(runs.map((r) => [r.ok, r.isolation])).toEqual([[true, "cloudflare"], [true, "cloudflare"]]);
    expect(payloads.map((p) => p.tenant).sort()).toEqual([A, B]);
  });

  test("installs dependencies once, reuses them, and reinstalls when they change", async () => {
    const pkg = (dir: string) => ({
      "package.json": JSON.stringify({ name: "app", dependencies: { dep: `file:./${dir}` } }),
      [`${dir}/package.json`]: `{"name":"dep","version":"1.0.0","main":"i.js"}`,
      [`${dir}/i.js`]: `module.exports = "${dir}"`,
      "a.test.ts": `import { test, expect } from "bun:test"; import d from "dep"; test("dep", () => expect(d).toBe("${dir}"));`,
    });
    const { workspaceId } = await upload(A, { files: pkg("one") });
    const run = async () =>
      (await (await call(A, "POST", "/v0/run_test", { workspaceId, noCache: true, shards: 1 })).json()) as {
        ok: boolean;
        shards: Array<{ stderr: string }>;
      };
    const marker = Path.join(root, "containers", `${A}-0`, "shard", "node_modules", "marker");
    const first = await run();
    expect(first.shards[0]!.stderr).not.toContain("install failed");
    expect(first.ok).toBe(true);
    Fs.writeFileSync(marker, "");
    expect((await run()).ok).toBe(true);
    expect(Fs.existsSync(marker)).toBe(true);
    await call(A, "POST", "/v0/modify_test", { workspaceId, files: pkg("two") });
    expect((await run()).ok).toBe(true);
    expect(Fs.existsSync(marker)).toBe(false);
  });

  test("a failed install is explained and never cached", async () => {
    const { workspaceId } = await upload(A, {
      files: {
        "package.json": `{"name":"x","dependencies":{"nope":"file:./missing"}}`,
        "a.test.ts": passing,
      },
    });
    for (let i = 0; i < 2; i++) {
      const r = (await (await call(A, "POST", "/v0/run_test", { workspaceId })).json()) as {
        ok: boolean;
        cachedShards: number;
        shards: Array<{ stderr: string }>;
      };
      expect(r.ok).toBe(false);
      expect(r.cachedShards).toBe(0);
      expect(r.shards[0]!.stderr).toContain("dependency install failed");
    }
  });

  test("slow runs send keep-alive bytes and still return valid JSON", async () => {
    const { workspaceId } = await upload(A, { files: { "a.test.ts": passing } });
    delayMs = 500;
    const text = await (await call(A, "POST", "/v0/run_test", { workspaceId, noCache: true })).text();
    delayMs = 0;
    expect(text.startsWith(" ")).toBe(true);
    expect((JSON.parse(text) as { ok: boolean }).ok).toBe(true);
  });

  test("stops new work once the monthly limit is used and says why", async () => {
    const id = "acct_cccccccccccc";
    const { workspaceId } = await upload(id, { files: { "a.test.ts": passing } }, "tiny");
    const run = async () =>
      (await (await call(id, "POST", "/v0/run_test", { workspaceId, noCache: true }, "tiny")).json()) as {
        ok: boolean;
        shards: Array<{ stderr: string }>;
      };
    expect((await run()).ok).toBe(true);
    payloads = [];
    const blocked = await run();
    expect(blocked.ok).toBe(false);
    expect(blocked.shards[0]!.stderr).toContain("Monthly compute limit");
    expect(payloads.length).toBe(0);
  });
});

describe("TenantPool", () => {
  const make = (over: Partial<ConstructorParameters<typeof TenantPool>[0]> = {}) =>
    new TenantPool({
      tenantId: A,
      dataDir: Fs.mkdtempSync(Path.join(root, "pool-")),
      maxSlots: 2,
      monthlySeconds: 1e6,
      ...over,
    });

  test("never leases one slot twice and never exceeds the plan's parallelism", async () => {
    const pool = make();
    const busy = new Set<number>();
    let peak = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        pool.withSlot(async (slot) => {
          expect(busy.has(slot)).toBe(false);
          busy.add(slot);
          peak = Math.max(peak, busy.size);
          await Bun.sleep(3);
          busy.delete(slot);
        }),
      ),
    );
    expect(peak).toBe(2);
  });

  test("bills the idle tail once, not again for back-to-back runs; failures free the slot", async () => {
    let now = Date.UTC(2026, 0, 5);
    const pool = make({ maxSlots: 1, now: () => now });
    const tail = TENANT_IDLE_MS / 1000;
    const run = () => pool.withSlot(async () => void (now += 10_000));
    await run();
    expect(pool.usedSeconds()).toBe(10 + tail);
    now += 30_000;
    await run(); // container was warm for 30 s in between
    expect(pool.usedSeconds()).toBe(10 + 30 + 10 + tail);
    await expect(pool.withSlot(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await run();
  });

  test("resets each month", async () => {
    let now = Date.UTC(2026, 0, 31);
    const pool = make({ monthlySeconds: 1, now: () => now });
    await pool.withSlot(async () => {});
    await expect(pool.withSlot(async () => {})).rejects.toBeInstanceOf(QuotaExceededError);
    now = Date.UTC(2026, 1, 2);
    await pool.withSlot(async () => {});
  });
});
