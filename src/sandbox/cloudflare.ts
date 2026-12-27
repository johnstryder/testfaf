import * as Fs from "node:fs";
import * as Path from "node:path";
import type { SnaptestConfigData } from "../config.ts";
import { walkFiles } from "../services/detector.ts";
import { collectShardClosure } from "../services/graph.ts";
import type { SandboxExecRequest, SandboxExecResult } from "./backend.ts";

const MAX_INLINE_FILES = 250;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** The Worker sends at most 4 MiB each of stdout and stderr, which JSON escapes can make 6 times longer. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/** Time on top of the test timeout: waiting for a busy slot, then a cold container start. */
const GRACE_MS = 60_000;

export interface CloudflareSandboxPayload {
  readonly shardId: string;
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
 * The Worker's exec URL. Plain http would show the code, the env and the token to the network,
 * so it is only allowed on this machine (`wrangler dev`).
 */
const execUrl = (base: string): string => {
  const url = `${base.replace(/\/+$/, "")}/v0/exec`;
  const { protocol, hostname } = new URL(url);
  const local = hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  if (protocol !== "https:" && !(protocol === "http:" && local)) {
    throw new Error("TESTFAF_CF_SANDBOX_URL must start with https:// (http:// only works for localhost).");
  }
  return url;
};

/** Reads the body as text, and stops the download once it is over `max` bytes. */
const readTextUpTo = async (res: Response, max: number): Promise<string> => {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > max) throw new Error(`Cloudflare Sandbox Worker response exceeded ${max} bytes.`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
};

/**
 * Executes a test shard inside a Cloudflare Container, run by the Worker and Durable
 * Object in deploy/cloudflare/ (one plain container exec per shard; no KVM needed).
 *
 * Streams only the minimal shard import closure on large monorepos so payloads stay
 * compact and sub-second over HTTP.
 */
export const executeInCloudflareSandbox = async (
  cfg: SnaptestConfigData,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> => {
  if (!cfg.cloudflareSandboxUrl) {
    throw new Error(
      "Cloudflare Sandbox backend requires TESTFAF_CF_SANDBOX_URL (see deploy/cloudflare/ to deploy your Worker + Sandbox).",
    );
  }
  const url = execUrl(cfg.cloudflareSandboxUrl);

  const relFiles =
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
        throw new Error(
          `Cloudflare Sandbox shard payload exceeded ${MAX_TOTAL_BYTES} bytes (${relFiles.length} files).`,
        );
      }
      files.push({ path: rel, contentBase64: data.toString("base64") });
    } catch (err) {
      if (err instanceof Error && err.message.includes("exceeded")) throw err;
    }
  }

  const payload: CloudflareSandboxPayload = {
    shardId: crypto.randomUUID(),
    // The Worker has slots 0 to 1023. A shard past those gets a fresh container.
    ...(req.shardIndex !== undefined && req.shardIndex < 1024 ? { slot: req.shardIndex } : {}),
    instance: cfg.cloudflareInstance,
    image: cfg.cloudflareImage,
    cmd: req.cmd,
    env: req.env,
    timeoutMs: req.timeoutMs,
    files,
  };

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cfg.cloudflareSandboxToken) {
    headers.authorization = `Bearer ${cfg.cloudflareSandboxToken}`;
  }

  const controller = new AbortController();
  const abortTimer = setTimeout(
    () => controller.abort(),
    req.timeoutMs + GRACE_MS,
  );

  const startedAt = performance.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "error", // A redirect would send the code to another address.
    });

    const text = await readTextUpTo(res, MAX_RESPONSE_BYTES);
    if (!res.ok) {
      throw new Error(
        `Cloudflare Sandbox Worker HTTP ${res.status}: ${text.slice(0, 500)}`,
      );
    }

    const parsed = JSON.parse(text) as CloudflareSandboxResponse;
    if (typeof parsed?.exitCode !== "number") {
      throw new Error("Cloudflare Sandbox Worker sent a response without an exit code.");
    }
    return {
      exitCode: parsed.exitCode,
      stdout: parsed.stdout ?? "",
      stderr: parsed.stderr ?? "",
      durationMs:
        typeof parsed.durationMs === "number"
          ? parsed.durationMs
          : Math.round(performance.now() - startedAt),
      timedOut: Boolean(parsed.timedOut || parsed.exitCode === 124),
    };
  } finally {
    clearTimeout(abortTimer);
  }
};
