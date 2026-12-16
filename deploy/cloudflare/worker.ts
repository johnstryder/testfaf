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
import { Files } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";

const INACTIVITY_TIMEOUT_MS = 20 * 60 * 1000;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>;
  SANDBOX_TOKEN?: string;
}

interface ExecPayload {
  shardId?: string;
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
  private ensureRunning(): Container {
    const c = this.ctx.container;
    if (!c) throw new Error("Container attachment is unavailable");
    if (!c.running) {
      c.start({ image: c.images.sandbox, instance: "standard-4", enableInternet: true });
    }
    return c;
  }

  private async sh(script: string, cwd = "/workspace") {
    const c = this.ensureRunning();
    await c.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    const p = await c.exec(["/bin/bash", "-lc", script], { cwd });
    const out = await p.output();
    return {
      exitCode: out.exitCode,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  }

  async runShard(payload: ExecPayload) {
    const startedAt = Date.now();
    const workDir = `/workspace/shard`;
    try {
      const c = this.ensureRunning();
      await this.sh(`rm -rf ${q(workDir)} && mkdir -p ${q(workDir)}`);
      const files = new Files(c);
      for (const f of payload.files ?? []) {
        if (!f.path || f.path.startsWith("/") || f.path.includes("..")) continue;
        const abs = `${workDir}/${f.path}`;
        await this.sh(`mkdir -p ${q(abs.slice(0, abs.lastIndexOf("/")))}`);
        const bytes = Uint8Array.from(atob(f.contentBase64), (ch) => ch.charCodeAt(0));
        await files.writeFile(abs, new Blob([bytes]).stream());
      }
      const envPrefix = Object.entries(payload.env ?? {})
        .map(([k, v]) => `${k}=${q(v)}`)
        .join(" ");
      const secs = Math.ceil((payload.timeoutMs ?? 60000) / 1000);
      const r = await this.sh(
        `${envPrefix ? `export ${envPrefix}; ` : ""}timeout ${secs} ${payload.cmd.map(q).join(" ")}`,
        workDir,
      );
      return { ...r, durationMs: Date.now() - startedAt, timedOut: r.exitCode === 124 };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
        timedOut: false,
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

const q = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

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
      const id = `shard-${(payload.shardId ?? crypto.randomUUID()).toLowerCase()}`.slice(0, 63);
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
