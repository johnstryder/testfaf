/**
 * testfaf on Cloudflare Containers (@cloudflare/sandbox 1.x).
 *
 * Routes (all except /health need `Authorization: Bearer $SANDBOX_TOKEN` when set):
 *   GET  /health
 *   POST /v0/exec           run one shard: { shardId?, cmd[], env?, timeoutMs?, files?[] }
 *   POST /v0/bench          start the 11-language benchmark in one container
 *                           { runId?, files?, shards?, only? } -> { runId }
 *   GET  /v0/bench/:runId   { done, exitCode?, result?, log }
 *
 * Deploy:
 *   cd deploy/cloudflare && bun install && bun run deploy
 */
import { DurableObject } from "cloudflare:workers";
import { buildShardScript, SETUP_FAILED, shellQuote as q, type ShardSetup } from "../../src/sandbox/shard-script.ts";

const INACTIVITY_TIMEOUT_MS = 20 * 60 * 1000;
/** Customer containers stop sooner; must match TENANT_IDLE_MS in src/hosted/tenant-pool.ts. */
const TENANT_IDLE_MS = 2 * 60 * 1000;
const TENANT = /^[a-z0-9_]{1,40}$/;
const TENANT_PREFIX = "tenant-";
const MAX_OUTPUT_CHARS = 128 * 1024;
const clip = (s: string) =>
  s.length <= MAX_OUTPUT_CHARS ? s : `[truncated]\n${s.slice(-MAX_OUTPUT_CHARS)}`;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHARD_PATH =
  "/usr/local/go/bin:/root/.cargo/bin:/root/.bun/bin:/usr/local/zig:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
type Instance = "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
const INSTANCES = new Set<string>(["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"]);

interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>;
  SANDBOX_TOKEN?: string;
}

interface ExecPayload {
  shardId?: string;
  /** Customer account: gets containers nobody else can use. */
  tenant?: string;
  setup?: ShardSetup;
  slot?: number;
  instance?: string;
  /** Container image key from wrangler.jsonc ("sandbox" = all toolchains, "bun" = small). */
  image?: string;
  cmd: Array<string>;
  env?: Record<string, string>;
  timeoutMs?: number;
  files?: Array<{ path: string; contentBase64: string }>;
}

interface BenchPayload {
  runId?: string;
  files?: number;
  shards?: number;
  only?: string;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const decoder = new TextDecoder();

export class Sandbox extends DurableObject<Env> {
  private instance: Instance = "standard-4";
  private image: string = "sandbox";

  private idleMs(): number {
    return this.ctx.id.name?.startsWith(TENANT_PREFIX) ? TENANT_IDLE_MS : INACTIVITY_TIMEOUT_MS;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The inactivity timeout is per Durable Object instance and is not inherited:
    // re-arm it whenever this object wakes up, or a warm container gets stopped.
    const c = ctx.container;
    if (c?.running) {
      void ctx.blockConcurrencyWhile(() => c.setInactivityTimeout(this.idleMs()));
    }
  }

  private async ensureRunning(): Promise<Container> {
    const c = this.ctx.container;
    if (!c) throw new Error("Container attachment is unavailable");
    if (!c.running) {
      const image = c.images[this.image] ?? c.images.sandbox;
      c.start({ image, instance: this.instance, enableInternet: true });
      await c.setInactivityTimeout(this.idleMs());
    }
    return c;
  }

  private async sh(script: string, cwd = "/workspace") {
    const c = await this.ensureRunning();
    const p = await c.exec(["/bin/bash", "-lc", script], { cwd });
    const out = await p.output();
    return {
      exitCode: out.exitCode,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  }

  /** One container exec per shard: files arrive on stdin, then the test command runs. */
  async runShard(payload: ExecPayload) {
    const startedAt = Date.now();
    if (payload.instance && INSTANCES.has(payload.instance)) this.instance = payload.instance as Instance;
    if (payload.image && NAME.test(payload.image)) this.image = payload.image;
    const workDir = `/workspace/shard`;
    try {
      const c = await this.ensureRunning();
      const manifest = (payload.files ?? [])
        .filter((f) => f.path && !f.path.startsWith("/") && !f.path.includes("..") && !/[\t\n]/.test(f.path))
        .map((f) => `${f.path}\t${f.contentBase64}\n`)
        .join("");
      const script = buildShardScript({ ...payload, workDir });
      const p = await c.exec(["/bin/bash", "-c", script], {
        cwd: "/workspace",
        env: { PATH: SHARD_PATH },
        stdin: new Blob([manifest]).stream(),
      });
      const out = await p.output();
      return {
        exitCode: out.exitCode,
        stdout: clip(decoder.decode(out.stdout)),
        stderr: clip(decoder.decode(out.stderr)),
        durationMs: Date.now() - startedAt,
        timedOut: out.exitCode === 124,
        infraError: out.exitCode === SETUP_FAILED,
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
        timedOut: false,
        infraError: true,
      };
    }
  }

  async startBench(p: BenchPayload) {
    const args = [
      "--files", String(p.files ?? 16),
      "--shards", String(p.shards ?? 4),
      "--work-dir", "/workspace/bench",
      ...(p.only ? ["--only", p.only] : []),
    ];
    // Run detached; results land in /workspace/bench.json, progress in bench.log.
    await this.sh(
      `rm -f /workspace/bench.* && cd /opt/testfaf && ` +
        `(nohup bash -c 'bun run bench/run-language-benchmarks.ts ${args.map(q).join(" ")} ` +
        `> /workspace/bench.json 2> /workspace/bench.log; echo $? > /workspace/bench.exit' ` +
        `> /dev/null 2>&1 &)`,
    );
    const cpu = await this.sh("nproc; free -g | awk '/Mem:/{print $2}'");
    return { started: true, host: cpu.stdout.trim().split("\n") };
  }

  async benchStatus() {
    const r = await this.sh(
      "cat /workspace/bench.exit 2>/dev/null; echo ---; tail -c 4000 /workspace/bench.log 2>/dev/null",
    );
    const [exitPart, log] = r.stdout.split("---\n");
    const done = exitPart.trim() !== "";
    let result: unknown = null;
    if (done) {
      const j = await this.sh("cat /workspace/bench.json");
      try {
        result = JSON.parse(j.stdout);
      } catch {
        result = j.stdout.slice(0, 4000);
      }
    }
    return { done, exitCode: done ? Number(exitPart.trim()) : null, result, log };
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, backend: "cloudflare-containers" });
    }
    if (env.SANDBOX_TOKEN) {
      const auth = request.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${env.SANDBOX_TOKEN}`) return json({ error: "Unauthorized" }, 401);
    }

    if (url.pathname === "/v0/exec" && request.method === "POST") {
      const payload = (await request.json().catch(() => null)) as ExecPayload | null;
      if (!payload || !Array.isArray(payload.cmd) || payload.cmd.length === 0) {
        return json({ error: "`cmd` must be a non-empty string array" }, 400);
      }
      if (payload.tenant !== undefined && !TENANT.test(payload.tenant)) {
        return json({ error: "bad tenant" }, 400);
      }
      // A slot pins the shard to a warm container (one per slot + instance type).
      const hasSlot = Number.isInteger(payload.slot) && (payload.slot as number) >= 0;
      if (payload.tenant !== undefined && !hasSlot) return json({ error: "`slot` is required" }, 400);
      const image = payload.image && NAME.test(payload.image) ? payload.image : "sandbox";
      const instance = INSTANCES.has(payload.instance ?? "") ? payload.instance : "standard-4";
      const pool = payload.tenant !== undefined ? `${TENANT_PREFIX}${payload.tenant}` : "pool";
      // Not truncated: cutting a tenant name could make two customers share a container.
      const id = hasSlot
        ? `${pool}-${image}-${instance}-${payload.slot}`
        : `shard-${(payload.shardId ?? crypto.randomUUID()).toLowerCase()}`.slice(0, 63);
      return json(await env.SANDBOX.getByName(id).runShard(payload));
    }

    if (url.pathname === "/v0/bench" && request.method === "POST") {
      const p = ((await request.json().catch(() => ({}))) ?? {}) as BenchPayload;
      const runId = (p.runId ?? `bench-${Date.now()}`).toLowerCase();
      if (!NAME.test(runId)) return json({ error: "bad runId" }, 400);
      const r = await env.SANDBOX.getByName(runId).startBench(p);
      return json({ runId, ...r });
    }

    const m = /^\/v0\/bench\/([^/]+)$/.exec(url.pathname);
    if (m && request.method === "GET") {
      if (!NAME.test(m[1])) return json({ error: "bad runId" }, 400);
      return json(await env.SANDBOX.getByName(m[1]).benchStatus());
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
