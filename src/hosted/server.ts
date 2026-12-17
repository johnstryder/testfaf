import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";
import type { TestfafConfigData } from "../config.ts";
import { makeWebHandler } from "../server.ts";
import { TenantPool } from "./tenant-pool.ts";

/**
 * Hosted testfaf: sits on localhost behind testfaf-web, which authenticates the
 * customer's API key and forwards the account in `x-testfaf-account-id`.
 *
 * Every account gets its own data dir, database, cache and containers.
 */
export interface PlanLimits {
  readonly shards: number;
  readonly monthlySeconds: number;
}

export interface HostedOptions {
  readonly token: string;
  readonly dataDir: string;
  readonly plans: Readonly<Record<string, PlanLimits>>;
  readonly config?: Partial<TestfafConfigData>;
  /** How long to wait before sending keep-alive whitespace on slow runs. */
  readonly keepAliveMs?: number;
}

interface Tenant {
  readonly plan: string;
  readonly pool: TenantPool;
  readonly web: ReturnType<typeof makeWebHandler>;
}

const ACCOUNT_ID = /^acct_[a-z0-9]{6,40}$/;
const MAX_TENANT_BYTES = 5 * 1024 * 1024 * 1024;
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

const json = (body: unknown, status: number) => Response.json(body, { status });

const sameToken = (a: string, b: string): boolean => {
  const h = (s: string) => Crypto.createHash("sha256").update(s).digest();
  return Crypto.timingSafeEqual(h(a), h(b));
};

const diskBytes = async (dir: string): Promise<number> => {
  const proc = Bun.spawn(["du", "-sb", dir], { stdout: "pipe", stderr: "ignore" });
  return Number((await new Response(proc.stdout).text()).split("\t")[0]) || 0;
};

/**
 * Cloudflare drops proxied requests with no bytes after ~100 s. JSON allows leading
 * whitespace, so slow responses start with spaces until the real body is ready.
 */
const withKeepAlive = async (pending: Promise<Response>, everyMs: number): Promise<Response> => {
  const first = await Promise.race([pending, Bun.sleep(everyMs).then(() => null)]);
  if (first) return first;
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(" "));
        timer = setInterval(() => controller.enqueue(enc.encode(" ")), everyMs);
        pending
          .then(async (res) => {
            const text = await res.text();
            // The 200 status is already sent, so errors have to be in the body.
            return res.ok ? text : JSON.stringify({ ok: false, error: "run_failed", status: res.status });
          })
          .catch(() => JSON.stringify({ ok: false, error: "run_failed", status: 500 }))
          .then((text) => {
            clearInterval(timer);
            try {
              controller.enqueue(enc.encode(text));
              controller.close();
            } catch {
              // client went away
            }
          });
      },
      cancel() {
        clearInterval(timer);
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
};

export const makeHostedHandler = (opts: HostedOptions) => {
  if (opts.token.length < 24) throw new Error("Hosted mode needs a runner token of 24+ characters");
  const tenants = new Map<string, Tenant>();
  const tenantDir = (id: string) => Path.join(opts.dataDir, "tenants", id);

  const tenantFor = async (id: string, plan: string, limits: PlanLimits): Promise<Tenant> => {
    const existing = tenants.get(id);
    if (existing?.plan === plan) return existing;
    const dataDir = tenantDir(id);
    const pool = new TenantPool({
      tenantId: id,
      dataDir,
      maxSlots: limits.shards,
      monthlySeconds: limits.monthlySeconds,
    });
    const web = makeWebHandler({
      ...opts.config,
      dataDir,
      apiToken: "",
      defaultIsolation: "cloudflare",
      maxConcurrency: limits.shards,
      tenant: pool,
    });
    const tenant = { plan, pool, web };
    // On a plan change the old handler just finishes its running requests.
    tenants.set(id, tenant);
    return tenant;
  };

  const fetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true, service: "testfaf-hosted" }, 200);

    const auth = req.headers.get("authorization") ?? "";
    if (!sameToken(auth, `Bearer ${opts.token}`)) return json({ error: "unauthorized" }, 401);

    const id = req.headers.get("x-testfaf-account-id") ?? "";
    const plan = req.headers.get("x-testfaf-plan") ?? "";
    const limits = Object.hasOwn(opts.plans, plan) ? opts.plans[plan] : undefined;
    if (!ACCOUNT_ID.test(id) || !limits) return json({ error: "bad_account" }, 400);

    const tenant = await tenantFor(id, plan, limits);

    if (url.pathname === "/v0/usage" && req.method === "GET") {
      return json(
        { plan, usedSeconds: tenant.pool.usedSeconds(), monthlySeconds: limits.monthlySeconds, shards: limits.shards },
        200,
      );
    }
    if (!url.pathname.startsWith("/v0/") && url.pathname !== "/mcp") {
      return json({ error: "not_found" }, 404);
    }
    if (req.method === "POST" && Fs.existsSync(tenantDir(id))) {
      if ((await diskBytes(tenantDir(id))) > MAX_TENANT_BYTES) {
        return json({ error: "storage_full", message: "Delete old workspaces to free space." }, 507);
      }
    }
    // Buffered so a long run does not depend on the client's upload stream.
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    const inner = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      ...(body ? { body } : {}),
    });
    return withKeepAlive(tenant.web.handler(inner), opts.keepAliveMs ?? 20_000);
  };

  return {
    fetch,
    dispose: async () => {
      for (const t of tenants.values()) {
        await t.web.dispose();
        t.pool.close();
      }
    },
  };
};

const hours = (name: string, fallback: number): number =>
  Number(process.env[name] ?? fallback) * 3600;

if (import.meta.main) {
  const handler = makeHostedHandler({
    token: process.env.TESTFAF_RUNNER_TOKEN ?? "",
    dataDir: process.env.TESTFAF_DATA_DIR ?? "/var/lib/testfaf",
    plans: {
      pro: { shards: 16, monthlySeconds: hours("TESTFAF_PRO_HOURS", 100) },
      team: { shards: 64, monthlySeconds: hours("TESTFAF_TEAM_HOURS", 400) },
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.PORT ?? "8621"),
    idleTimeout: 255,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: handler.fetch,
  });
  console.log(`testfaf hosted runner on http://127.0.0.1:${server.port}`);
}
