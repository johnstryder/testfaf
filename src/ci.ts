import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";
import type {
  IsolationMode,
  RunMode,
  RunTestResponse,
  RunnerKind,
  ShardResult,
  UploadTestResponse,
} from "./schema.ts";

export const DEFAULT_TESTFAF_URL = "http://127.0.0.1:8787";
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 15 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 20_000;

const SKIP_WALK_DIRS = new Set([
  ".git",
  ".github",
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".gradle",
  "bin",
  "obj",
  "vendor",
  ".testfaf",
]);

export interface CollectFilesOptions {
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFiles?: number;
}

export interface CollectedFiles {
  readonly files: Record<string, string>;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skippedBinary: number;
  readonly skippedLarge: number;
}

const isLikelyBinary = (buf: Buffer): boolean => {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
};

const listGitTrackedAndUntracked = (rootDir: string): Array<string> | null => {
  try {
    const check = Bun.spawnSync(["git", "rev-parse", "--is-inside-work-tree"], {
      cwd: rootDir,
      stdout: "pipe",
      stderr: "ignore",
    });
    if (check.exitCode !== 0 || check.stdout.toString("utf-8").trim() !== "true") {
      return null;
    }
    const ls = Bun.spawnSync(
      ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: rootDir,
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    if (ls.exitCode !== 0) return null;
    return ls.stdout
      .toString("utf-8")
      .split("\0")
      .filter((p) => p.length > 0)
      .map((p) => p.replace(/\\/g, "/"))
      .sort();
  } catch {
    return null;
  }
};

const walkWorkspaceFiles = (rootDir: string): Array<string> => {
  const out: Array<string> = [];
  const visit = (absDir: string, relDir: string) => {
    let entries: Array<Fs.Dirent>;
    try {
      entries = Fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_WALK_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = Path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        visit(abs, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  visit(rootDir, "");
  return out.sort();
};

/**
 * Collects UTF-8 project files to upload over `/v0/upload_test`.
 * Respects `.gitignore` inside git repositories and skips symlinks/binaries.
 */
export const collectWorkspaceFiles = (
  rootDir: string,
  opts: CollectFilesOptions = {},
): CollectedFiles => {
  const absRoot = Path.resolve(rootDir);
  if (!Fs.existsSync(absRoot) || !Fs.statSync(absRoot).isDirectory()) {
    throw new Error(`Directory does not exist: ${rootDir}`);
  }

  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;

  const candidates = listGitTrackedAndUntracked(absRoot) ?? walkWorkspaceFiles(absRoot);
  const files: Record<string, string> = {};
  let fileCount = 0;
  let totalBytes = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;

  for (const rel of candidates) {
    // A name such as `fix..data.ts` is fine; only a `..` segment leaves the project.
    if (Path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) continue;
    const abs = Path.join(absRoot, rel);
    let st: Fs.Stats;
    try {
      st = Fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (st.size > maxFileBytes) {
      skippedLarge++;
      continue;
    }
    const buf = Fs.readFileSync(abs);
    if (isLikelyBinary(buf)) {
      skippedBinary++;
      continue;
    }
    if (fileCount + 1 > maxFiles) {
      throw new Error(
        `Project exceeds max file limit (${maxFiles} files). Add generated files to .gitignore or pass --git-url for public repos.`,
      );
    }
    if (totalBytes + buf.length > maxTotalBytes) {
      throw new Error(
        `Project exceeds upload payload limit (${Math.round(maxTotalBytes / (1024 * 1024))} MB). Add large assets to .gitignore or pass --git-url for public repos.`,
      );
    }
    files[rel] = buf.toString("utf-8");
    fileCount++;
    totalBytes += buf.length;
  }

  if (fileCount === 0) {
    throw new Error(`No uploadable source/test files found in ${rootDir}`);
  }

  return { files, fileCount, totalBytes, skippedBinary, skippedLarge };
};

export interface RemoteCiOptions {
  readonly dir?: string;
  readonly url?: string;
  readonly token?: string;
  readonly name?: string;
  readonly runner?: RunnerKind;
  readonly mode?: RunMode;
  readonly files?: ReadonlyArray<string>;
  readonly filter?: string;
  readonly shards?: number;
  readonly isolation?: IsolationMode;
  readonly noCache?: boolean;
  readonly timeoutMs?: number;
  /** Version of the outside app boundary tests reach; see `RunTestRequest.externalRef`. */
  readonly externalRef?: string;
  readonly gitUrl?: string;
  readonly ref?: string;
  readonly keepWorkspace?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface RemoteCiResult {
  readonly uploaded: UploadTestResponse;
  readonly run: RunTestResponse;
  readonly cleanedUp: boolean;
  readonly skippedBinary: number;
  readonly skippedLarge: number;
}

export class RemoteApiError extends Error {
  constructor(
    readonly status: number,
    readonly endpoint: string,
    message: string,
    readonly body?: unknown,
  ) {
    // The CLI prints it to the job log, where `::` at the start of a line and `##[` anywhere are commands.
    super(oneLine(message).replaceAll("##[", "## ["));
    this.name = "RemoteApiError";
  }
}

const formatApiError = (status: number, endpoint: string, rawText: string): RemoteApiError => {
  let parsed: Record<string, unknown> | undefined;
  try {
    const val = JSON.parse(rawText.trim());
    if (val && typeof val === "object") parsed = val as Record<string, unknown>;
  } catch {
    // plain text error body
  }

  const msg = typeof parsed?.message === "string" ? parsed.message : undefined;
  const errCode = typeof parsed?.error === "string" ? parsed.error : undefined;

  if (status === 401) {
    return new RemoteApiError(
      status,
      endpoint,
      `Authentication failed (HTTP 401) on ${endpoint}: ${msg ?? errCode ?? "set TESTFAF_API_TOKEN or pass --token"}`,
      parsed,
    );
  }
  const detail = msg ?? errCode ?? rawText.trim().slice(0, 300) ?? `HTTP ${status}`;
  return new RemoteApiError(status, endpoint, `testfaf API error (${status}) on ${endpoint}: ${detail}`, parsed);
};

const apiJson = async <T>(
  fetchImpl: typeof fetch,
  baseUrl: string,
  path: string,
  opts: {
    readonly method: "GET" | "POST" | "DELETE";
    readonly token?: string;
    readonly body?: unknown;
  },
): Promise<T> => {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}${path}`;
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
  };

  const res = await fetchImpl(endpoint, {
    method: opts.method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

  const text = await res.text();
  if (!res.ok) {
    throw formatApiError(res.status, path, text);
  }
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new RemoteApiError(
      res.status,
      path,
      `Invalid JSON response from ${path}: ${trimmed.slice(0, 200)}`,
    );
  }
};

/**
 * Uploads a project (working tree or public `gitUrl`) to a remote testfaf server,
 * executes tests across parallel shards, and cleans up the temporary workspace.
 */
export const runRemoteCi = async (opts: RemoteCiOptions): Promise<RemoteCiResult> => {
  const baseUrl = (opts.url ?? process.env.TESTFAF_URL ?? DEFAULT_TESTFAF_URL).replace(/\/+$/, "");
  const token = opts.token ?? process.env.TESTFAF_API_TOKEN;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const dir = opts.dir ?? ".";

  let uploadPayload: Record<string, unknown>;
  let skippedBinary = 0;
  let skippedLarge = 0;

  if (opts.gitUrl) {
    uploadPayload = {
      ...(opts.name ? { name: opts.name } : {}),
      gitUrl: opts.gitUrl,
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.runner ? { runner: opts.runner } : {}),
    };
  } else {
    const collected = collectWorkspaceFiles(dir);
    skippedBinary = collected.skippedBinary;
    skippedLarge = collected.skippedLarge;
    uploadPayload = {
      name: opts.name ?? Path.basename(Path.resolve(dir)),
      files: collected.files,
      ...(opts.runner ? { runner: opts.runner } : {}),
    };
  }

  const uploaded = await apiJson<UploadTestResponse>(fetchImpl, baseUrl, "/v0/upload_test", {
    method: "POST",
    ...(token ? { token } : {}),
    body: uploadPayload,
  });

  let cleanedUp = false;
  try {
    const runPayload: Record<string, unknown> = {
      workspaceId: uploaded.workspaceId,
      revisionId: uploaded.revisionId,
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.files && opts.files.length > 0 ? { files: opts.files } : {}),
      ...(opts.filter ? { filter: opts.filter } : {}),
      ...(opts.shards !== undefined ? { shards: opts.shards } : {}),
      ...(opts.runner ? { runner: opts.runner } : {}),
      ...(opts.isolation ? { isolation: opts.isolation } : {}),
      ...(opts.noCache !== undefined ? { noCache: opts.noCache } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.externalRef ? { externalRef: opts.externalRef } : {}),
    };

    const run = await apiJson<RunTestResponse>(fetchImpl, baseUrl, "/v0/run_test", {
      method: "POST",
      ...(token ? { token } : {}),
      body: runPayload,
    });

    if (!opts.keepWorkspace) {
      cleanedUp = await deleteWorkspaceQuietly(fetchImpl, baseUrl, uploaded.workspaceId, token);
    }

    return { uploaded, run, cleanedUp, skippedBinary, skippedLarge };
  } catch (err) {
    if (!opts.keepWorkspace) {
      await deleteWorkspaceQuietly(fetchImpl, baseUrl, uploaded.workspaceId, token);
    }
    throw err;
  }
};

const deleteWorkspaceQuietly = async (
  fetchImpl: typeof fetch,
  baseUrl: string,
  workspaceId: string,
  token: string | undefined,
): Promise<boolean> => {
  try {
    await apiJson(fetchImpl, baseUrl, `/v0/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "DELETE",
      ...(token ? { token } : {}),
    });
    return true;
  } catch {
    return false;
  }
};

const escapeAnnotation = (text: string): string =>
  text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

const escapeProp = (text: string): string =>
  escapeAnnotation(text).replace(/:/g, "%3A").replace(/,/g, "%2C");

const formatMs = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;

const shardLogSnippet = (shard: ShardResult, maxChars = 4000): string => {
  const combined = [shard.stderr.trim(), shard.stdout.trim()].filter(Boolean).join("\n");
  if (!combined) return `(exit code ${shard.exitCode}, no output)`;
  return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars)}\n... [truncated]`;
};

const oneLine = (text: string): string => text.replace(/[\r\n]+/g, " ");

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A server's value in a table: one line, with nothing that ends the cell or its code span. */
const cell = (text: string): string => escapeHtml(oneLine(text)).replace(/[`|]/g, "");

/** A code block whose fence is longer than any run of backticks in `text`, so `text` cannot end it. */
const codeBlock = (text: string): string => {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
};

/** Generates a GitHub Actions Job Summary markdown table + failing shard logs. */
export const formatGithubSummary = (result: RemoteCiResult): string => {
  const { run, uploaded } = result;
  const speedup =
    run.wallTimeMs > 0 ? `${(run.summedShardMs / run.wallTimeMs).toFixed(1)}x` : "1.0x";
  const status = run.ok ? "Passed" : "Failed";

  const lines: Array<string> = [
    `## testfaf: ${status}`,
    "",
    `| Metric | Value |`,
    `| --- | --- |`,
    `| Runner | \`${cell(run.runner)}\` (${cell(run.isolation)}) |`,
    `| Tests | **${run.passed} passed**, ${run.failed} failed, ${run.skipped} skipped |`,
    `| Shards | ${run.shards.length} total (${run.cachedShards} cached, ${run.executedShards} executed) |`,
    `| Wall time | **${formatMs(run.wallTimeMs)}** (summed ${formatMs(run.summedShardMs)}, ${speedup}) |`,
    `| Upload | ${uploaded.fileCount} files in ${formatMs(uploaded.durationMs)} |`,
  ];

  if (run.message) {
    lines.push("", codeBlock(run.message));
  }

  const failingShards = run.shards.filter((s) => !s.ok);
  if (failingShards.length > 0) {
    lines.push("", "### Failing shards");
    for (const shard of failingShards) {
      const label = shard.files.length > 0 ? shard.files.join(", ") : `shard ${shard.shardIndex + 1}`;
      lines.push(
        "",
        `<details><summary>Shard ${shard.shardIndex + 1}/${shard.shardCount} (exit ${shard.exitCode}) — ${escapeHtml(oneLine(label))}</summary>`,
        "",
        codeBlock(shardLogSnippet(shard)),
        "",
        "</details>",
      );
    }
  }

  lines.push("");
  return lines.join("\n");
};

/** Generates GitHub Actions `::error` workflow commands for failed runs/shards. */
export const formatGithubAnnotations = (run: RunTestResponse): Array<string> => {
  if (run.ok) return [];
  const failing = run.shards.filter((s) => !s.ok);
  if (failing.length === 0) {
    return [
      `::error title=${escapeProp(`testfaf (${run.runner})`)}::${escapeAnnotation(run.message ?? "Test run failed")}`,
    ];
  }
  return failing.map((shard) => {
    const title = `testfaf shard ${shard.shardIndex + 1}/${shard.shardCount} failed (exit ${shard.exitCode})`;
    const props = [
      ...(shard.files.length === 1 ? [`file=${escapeProp(shard.files[0]!)}`] : []),
      `title=${escapeProp(title)}`,
    ].join(",");
    return `::error ${props}::${escapeAnnotation(shardLogSnippet(shard, 1000))}`;
  });
};

/** Writes GitHub Actions step outputs & job summary when running in GitHub Actions. */
export const emitGithubActionsOutputs = (
  result: RemoteCiResult,
  env: Record<string, string | undefined> = process.env,
): void => {
  const { run, uploaded } = result;
  if (env.GITHUB_STEP_SUMMARY) {
    Fs.appendFileSync(env.GITHUB_STEP_SUMMARY, formatGithubSummary(result), "utf-8");
  }
  if (env.GITHUB_OUTPUT) {
    const pairs: Array<[string, string]> = [
      ["ok", String(run.ok)],
      ["passed", String(run.passed)],
      ["failed", String(run.failed)],
      ["skipped", String(run.skipped)],
      ["wall_time_ms", String(run.wallTimeMs)],
      ["cached_shards", String(run.cachedShards)],
      ["executed_shards", String(run.executedShards)],
      ["runner", run.runner],
      ["workspace_id", uploaded.workspaceId],
      ["run_id", run.runId],
    ];
    Fs.appendFileSync(
      env.GITHUB_OUTPUT,
      // The runner and ids come from the server: a line break in one would set another output.
      `${pairs.map(([k, v]) => `${k}=${oneLine(v)}`).join("\n")}\n`,
      "utf-8",
    );
  }
  if (env.GITHUB_ACTIONS === "true") {
    for (const line of formatGithubAnnotations(run)) {
      console.log(line);
    }
  }
};

/**
 * Text from tests or the server, kept from being read as workflow commands under GitHub Actions: a test that
 * prints `::error::` or `::add-mask::` must not create annotations or change the job.
 */
const rawOutput = (text: string, env: Record<string, string | undefined>): string => {
  if (env.GITHUB_ACTIONS !== "true") return text;
  const token = Crypto.randomBytes(16).toString("hex");
  return `::stop-commands::${token}\n${text}\n::${token}::`;
};

export const formatCiConsoleReport = (
  result: RemoteCiResult,
  env: Record<string, string | undefined> = process.env,
): string => {
  const { run, uploaded } = result;
  const speedup =
    run.wallTimeMs > 0 ? `${(run.summedShardMs / run.wallTimeMs).toFixed(1)}x` : "1.0x";
  const lines: Array<string> = [
    `[testfaf] ${run.ok ? "PASS" : "FAIL"} (${run.runner}, ${run.isolation}) — ${run.passed} passed, ${run.failed} failed, ${run.skipped} skipped`,
    `[testfaf] ${run.shards.length} shard(s) (${run.cachedShards} cached, ${run.executedShards} executed) in ${formatMs(run.wallTimeMs)} (summed ${formatMs(run.summedShardMs)}, ${speedup}) · uploaded ${uploaded.fileCount} files in ${formatMs(uploaded.durationMs)}`,
  ];
  const notUploaded = result.skippedLarge + result.skippedBinary;
  if (notUploaded > 0) {
    lines.push(
      `[testfaf] did not upload ${notUploaded} file(s): ${result.skippedLarge} too large, ${result.skippedBinary} binary`,
    );
  }
  if (run.message) {
    lines.push(`[testfaf] ${run.message}`);
  }
  for (const shard of run.shards) {
    if (shard.ok) continue;
    lines.push(
      `\n--- shard ${shard.shardIndex + 1}/${shard.shardCount} (exit ${shard.exitCode}) [${shard.files.join(", ")}] ---`,
      shardLogSnippet(shard),
    );
  }
  // All of it: the message and the file names come from the server and the project too.
  return rawOutput(lines.join("\n"), env);
};
