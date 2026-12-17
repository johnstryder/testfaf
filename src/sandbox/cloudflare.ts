import * as Fs from "node:fs";
import * as Path from "node:path";
import type { SnaptestConfigData } from "../config.ts";
import { walkFiles } from "../services/detector.ts";
import { collectShardClosure } from "../services/graph.ts";
import { QuotaExceededError } from "../hosted/tenant-pool.ts";
import type { SandboxExecRequest, SandboxExecResult } from "./backend.ts";
import { planSetup } from "./setup.ts";
import type { ShardSetup } from "./shard-script.ts";

const MAX_INLINE_FILES = 250;
/** Hosted runs send the whole project: an import closure misses lockfiles, configs and fixtures. */
const MAX_HOSTED_FILES = 20_000;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export interface CloudflareSandboxPayload {
  readonly shardId: string;
  /** Customer account; their containers are never shared with anyone else. */
  readonly tenant?: string;
  readonly setup?: ShardSetup;
  /** Warm worker slot (one container per slot+instance); omitted = fresh container. */
  readonly slot?: number;
  readonly instance?: string;
  readonly image?: string;
  readonly cmd: ReadonlyArray<string>;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly contentBase64: string;
  }>;
}

export interface CloudflareSandboxResponse {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut?: boolean;
  readonly infraError?: boolean;
}

const listBoundedFiles = (rootDir: string, limit: number): Array<string> | null => {
  const out: Array<string> = [];
  const skip = new Set([".git", "node_modules", ".next", "dist", "build", ".testfaf", "target"]);
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];
  while (stack.length > 0) {
    const { abs, rel } = stack.pop()!;
    let entries: Array<Fs.Dirent>;
    try {
      entries = Fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = Path.join(abs, e.name);
      if (e.isDirectory()) {
        stack.push({ abs: childAbs, rel: childRel });
      } else if (e.isFile()) {
        out.push(childRel);
        if (out.length > limit) return null;
      }
    }
  }
  return out.sort();
};

/**
 * Executes a test shard inside a Cloudflare Sandbox (Firecracker microVM container
 * backed by a Cloudflare Worker + Durable Object).
 *
 * Streams only the minimal shard import closure on large monorepos so payloads stay
 * compact and sub-second over HTTP.
 */
export const executeInCloudflareSandbox = async (
  cfg: SnaptestConfigData,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  const tenant = cfg.tenant;
  if (!tenant) return executeShard(cfg, req, req.shardIndex);
  try {
    return await tenant.withSlot((slot) => executeShard(cfg, req, slot));
  } catch (err) {
    // Customers see why the run stopped instead of a bare HTTP 500.
    const known = err instanceof QuotaExceededError || err instanceof ShardTooLargeError;
    if (!known) console.error(`[testfaf] ${tenant.tenantId}: ${String(err)}`);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `[testfaf] ${known ? err.message : "The sandbox could not run this shard. Please retry."}`,
      durationMs: 0,
      timedOut: false,
      infraError: true,
    };
  }
};

class ShardTooLargeError extends Error {}

const executeShard = async (
  cfg: SnaptestConfigData,
  req: SandboxExecRequest,
  slot: number | undefined,
): Promise<SandboxExecResult> => {
  if (!cfg.cloudflareSandboxUrl) {
    throw new Error(
      "Cloudflare Sandbox backend requires TESTFAF_CF_SANDBOX_URL (see deploy/cloudflare/ to deploy your Worker + Sandbox).",
    );
  }

  const hostedFiles = cfg.tenant ? listBoundedFiles(req.rootDir, MAX_HOSTED_FILES) : null;
  if (cfg.tenant && !hostedFiles) {
    throw new ShardTooLargeError(`Project has more than ${MAX_HOSTED_FILES} files.`);
  }
  const relFiles = hostedFiles ? hostedFiles :
    req.shardFiles && req.shardFiles.length > 0
      ? (listBoundedFiles(req.rootDir, MAX_INLINE_FILES) ??
        collectShardClosure(req.rootDir, req.shardFiles))
      : walkFiles(req.rootDir);

  const files: Array<{ path: string; contentBase64: string }> = [];
  let totalBytes = 0;
  for (const rel of relFiles) {
    try {
      const data = Fs.readFileSync(Path.join(req.rootDir, rel));
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new ShardTooLargeError(
          `Project is too large to send: over ${MAX_TOTAL_BYTES / 1024 / 1024} MB of source files.`,
        );
      }
      files.push({ path: rel, contentBase64: data.toString("base64") });
    } catch (err) {
      if (err instanceof ShardTooLargeError) throw err;
    }
  }

  const setup = planSetup(req.rootDir, files.map((f) => f.path), req.runner);
  const payload: CloudflareSandboxPayload = {
    shardId: crypto.randomUUID(),
    ...(cfg.tenant ? { tenant: cfg.tenant.tenantId } : {}),
    ...(setup ? { setup } : {}),
    ...(slot !== undefined ? { slot } : {}),
    instance: cfg.cloudflareInstance,
    image: cfg.cloudflareImage,
    cmd: req.cmd,
    env: req.env,
    timeoutMs: req.timeoutMs,
    files,
  };

  const url = `${cfg.cloudflareSandboxUrl.replace(/\/+$/, "")}/v0/exec`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cfg.cloudflareSandboxToken) {
    headers.authorization = `Bearer ${cfg.cloudflareSandboxToken}`;
  }

  const controller = new AbortController();
  const abortTimer = setTimeout(
    () => controller.abort(),
    req.timeoutMs + (setup?.timeoutMs ?? 0) + 60000,
  );

  const startedAt = performance.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `Cloudflare Sandbox Worker HTTP ${res.status}: ${text.slice(0, 500)}`,
      );
    }

    const parsed = JSON.parse(text) as CloudflareSandboxResponse;
    return {
      exitCode: parsed.exitCode,
      stdout: parsed.stdout ?? "",
      stderr: parsed.stderr ?? "",
      durationMs:
        typeof parsed.durationMs === "number"
          ? parsed.durationMs
          : Math.round(performance.now() - startedAt),
      timedOut: Boolean(parsed.timedOut || parsed.exitCode === 124),
      ...(parsed.infraError ? { infraError: true } : {}),
    };
  } finally {
    clearTimeout(abortTimer);
  }
};
