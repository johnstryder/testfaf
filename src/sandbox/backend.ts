import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  isFirecrackerAvailable,
  TestfafConfig,
  type TestfafConfigData,
} from "../config.ts";
import { SandboxError } from "../errors.ts";
import type { IsolationMode } from "../schema.ts";
import { cloneDirFast } from "../services/snapshot-store.ts";
import { executeInCloudflareSandbox } from "./cloudflare.ts";
import { executeInFirecrackerSnapshot } from "./firecracker.ts";

export interface SandboxExecRequest {
  readonly rootDir: string;
  readonly cmd: ReadonlyArray<string>;
  readonly env: Record<string, string>;
  readonly isolation: IsolationMode;
  readonly timeoutMs: number;
  /** Optional shard test files so microVM backends can stream only their import closure on giant monorepos. */
  readonly shardFiles?: ReadonlyArray<string>;
  /** Shard position, so remote backends can pin each shard to a warm worker slot. */
  readonly shardIndex?: number;
}

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  /** `performance.now()` when the isolation was up and the command started, when known. */
  readonly readyAt?: number;
}

export interface SandboxBackendService {
  readonly execute: (
    req: SandboxExecRequest,
  ) => Effect.Effect<SandboxExecResult, SandboxError>;
  /**
   * Effective core count `C` for `isolation`: the configured per-backend value when set,
   * otherwise a one-time `nproc` probe inside that sandbox whose result is cached.
   */
  readonly effectiveCores: (
    isolation: IsolationMode,
  ) => Effect.Effect<number, SandboxError>;
}

export class SandboxBackend extends Context.Service<
  SandboxBackend,
  SandboxBackendService
>()("SandboxBackend") {}

/** Parses the stdout of `nproc` into a positive integer core count. */
export const parseCoreCount = (stdout: string): number | undefined => {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

const MAX_OUTPUT_BYTES = 128 * 1024;

const truncateOutput = (text: string): string =>
  text.length <= MAX_OUTPUT_BYTES
    ? text
    : `${text.slice(0, MAX_OUTPUT_BYTES)}\n... [truncated ${text.length - MAX_OUTPUT_BYTES} chars]`;

const runSpawnWithTimeout = async (
  cmd: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<SandboxExecResult> => {
  const startedAt = performance.now();
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...cmd], {
      cwd,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
      detached: true, // Its own process group, so a timeout also stops what it started.
    });
  } catch (e) {
    // A runner that is not installed fails its shard, as a shell would, instead of the request.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return {
      exitCode: 127,
      stdout: "",
      stderr: `[testfaf] ${cmd[0]} not found: install it to run these tests`,
      durationMs: Math.round(performance.now() - startedAt),
      timedOut: false,
    };
  }

  const readyAt = performance.now();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // already exited
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout: truncateOutput(stdout),
      stderr: truncateOutput(
        timedOut ? `${stderr}\n[testfaf] shard timed out after ${timeoutMs}ms` : stderr,
      ),
      durationMs: Math.round(performance.now() - startedAt),
      timedOut,
      readyAt,
    };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Deletes a shard's scratch folder. Tests can leave folders there that their owner may not
 * write (a test copying a read-only tree into `tmp_path`, say), which `rmSync` cannot empty:
 * those are made writable and the delete is tried again. The shard's result stands either way.
 */
export const removeScratchDir = (dir: string): void => {
  try {
    Fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // Unlocked below.
  }
  const unlock = (d: string) => {
    try {
      Fs.chmodSync(d, 0o700);
    } catch {
      return;
    }
    let entries: Array<Fs.Dirent> = [];
    try {
      entries = Fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    // A Dirent for a link is never a directory, so this stays inside `dir`.
    for (const e of entries) if (e.isDirectory()) unlock(Path.join(d, e.name));
  };
  unlock(dir);
  try {
    Fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left on disk; the shard already finished.
  }
};

/**
 * Ephemeral sandbox overlay: clones the revision into a scratch dir on the SAME
 * filesystem (`dataDir/shards`) so hardlinks/CoW reflinks never hit EXDEV cross-device
 * full file copies, then removes the scratch dir right after exit.
 */
const withEphemeralOverlay = async <T>(
  dataDir: string,
  baseDir: string,
  fn: (workDir: string) => Promise<T>,
): Promise<T> => {
  const shardsRoot = Path.join(dataDir, "shards");
  Fs.mkdirSync(shardsRoot, { recursive: true });
  const scratchDir = Path.join(
    shardsRoot,
    `shard-${Crypto.randomBytes(6).toString("hex")}`,
  );
  cloneDirFast(baseDir, scratchDir);
  try {
    return await fn(scratchDir);
  } finally {
    removeScratchDir(scratchDir);
  }
};

/**
 * Firecracker Unix-socket HTTP client contract (ready for R630 / Vultr bare metal).
 * Uses `fetch(..., { unix: socketPath })` supported natively by Bun.
 */
export const firecrackerSocketRequest = async (
  socketPath: string,
  method: "PUT" | "PATCH" | "GET",
  endpoint: string,
  body?: unknown,
): Promise<{ status: number; body: string }> => {
  const res = await fetch(`http://localhost${endpoint}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    // Bun supports Unix domain sockets via the `unix` fetch option
    unix: socketPath,
  } as RequestInit);
  return { status: res.status, body: await res.text() };
};

const executeFirecracker = (
  cfg: TestfafConfigData,
  req: SandboxExecRequest,
): Effect.Effect<SandboxExecResult, SandboxError> =>
  Effect.gen(function* () {
    if (!isFirecrackerAvailable(cfg)) {
      return yield* new SandboxError({
        isolation: "firecracker",
        message:
          "Firecracker backend requires Linux `/dev/kvm`, `firecracker` binary, kernel (`vmlinux`), and rootfs (`rootfs.ext4`). Run `scripts/build-firecracker-rootfs.sh` or set TESTFAF_FIRECRACKER_*.",
      });
    }
    return yield* Effect.tryPromise({
      try: () => executeInFirecrackerSnapshot(cfg, req),
      catch: (e) =>
        new SandboxError({
          isolation: "firecracker",
          message: e instanceof Error ? e.message : String(e),
        }),
    });
  });

export const SandboxBackendLive = Layer.effect(
  SandboxBackend,
  Effect.gen(function* () {
    const cfg = yield* TestfafConfig;
    const coresCache = new Map<IsolationMode, number>();
    const probeInFlight = new Map<IsolationMode, Promise<number>>();

    const execute: SandboxBackendService["execute"] = (req) => {
      if (req.isolation === "firecracker") {
        return executeFirecracker(cfg, req);
      }

      if (req.isolation === "cloudflare") {
        return Effect.tryPromise({
          try: () => executeInCloudflareSandbox(cfg, req),
          catch: (e) =>
            new SandboxError({
              isolation: "cloudflare",
              message: e instanceof Error ? e.message : String(e),
            }),
        });
      }

      return Effect.tryPromise({
        try: async () => {
          if (req.isolation === "namespace") {
            return withEphemeralOverlay(cfg.dataDir, req.rootDir, async (workDir) => {
              if (!Bun.which("unshare")) {
                throw new Error("`unshare` binary not found for namespace isolation");
              }
              const nsCmd = [
                "unshare",
                "--user",
                "--map-root-user",
                "--pid",
                "--fork",
                "--mount-proc",
                "--",
                ...req.cmd,
              ];
              return runSpawnWithTimeout(nsCmd, workDir, req.env, req.timeoutMs);
            });
          }
          // Fast path for process mode: run directly against immutable revision dir
          // with an isolated per-shard TMPDIR (avoids copying 30k+ files per shard).
          const shardTmp = Path.join(
            cfg.dataDir,
            "shards",
            `tmp-${Crypto.randomBytes(6).toString("hex")}`,
          );
          Fs.mkdirSync(shardTmp, { recursive: true });
          try {
            return await runSpawnWithTimeout(
              req.cmd,
              req.rootDir,
              { ...req.env, TMPDIR: shardTmp },
              req.timeoutMs,
            );
          } finally {
            removeScratchDir(shardTmp);
          }
        },
        catch: (e) =>
          new SandboxError({
            isolation: req.isolation,
            message: e instanceof Error ? e.message : String(e),
          }),
      });
    };

    const probeCoresOnce = (isolation: IsolationMode): Promise<number> => {
      const existing = probeInFlight.get(isolation);
      if (existing) return existing;

      const task = (async (): Promise<number> => {
        const probeDir = Path.join(
          cfg.dataDir,
          "shards",
          `probe-${Crypto.randomBytes(6).toString("hex")}`,
        );
        Fs.mkdirSync(probeDir, { recursive: true });
        try {
          const res = await Effect.runPromise(
            execute({
              rootDir: probeDir,
              cmd: ["nproc"],
              env: {},
              isolation,
              timeoutMs: cfg.defaultTimeoutMs,
              shardIndex: 0,
            }),
          );
          const parsed = res.exitCode === 0 ? parseCoreCount(res.stdout) : undefined;
          const cores = parsed ?? 1;
          coresCache.set(isolation, cores);
          return cores;
        } finally {
          removeScratchDir(probeDir);
          probeInFlight.delete(isolation);
        }
      })();

      probeInFlight.set(isolation, task);
      return task;
    };

    const effectiveCores: SandboxBackendService["effectiveCores"] = (isolation) => {
      const configured = cfg.backendCores[isolation];
      if (configured !== undefined && Number.isInteger(configured) && configured > 0) {
        return Effect.succeed(configured);
      }
      const cached = coresCache.get(isolation);
      if (cached !== undefined) {
        return Effect.succeed(cached);
      }
      return Effect.tryPromise({
        try: () => probeCoresOnce(isolation),
        catch: (e) =>
          e instanceof SandboxError
            ? e
            : new SandboxError({
                isolation,
                message: e instanceof Error ? e.message : String(e),
              }),
      });
    };

    return { execute, effectiveCores };
  }),
);
