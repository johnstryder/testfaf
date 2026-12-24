#!/usr/bin/env bun
import * as Path from "node:path";
import {
  emitGithubActionsOutputs,
  formatCiConsoleReport,
  runRemoteCi,
} from "./ci.ts";
import type { IsolationMode, RunMode, RunnerKind } from "./schema.ts";

const args = process.argv.slice(2);
const command = args[0] ?? "help";

/** `--name value` or `--name=value`; the second form takes a value that starts with `--`. */
const flagValue = (name: string): string | undefined => {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (val === undefined || val.startsWith("--")) {
    console.error(`Missing value for ${name}${val === undefined ? "" : ` (got "${val}"; write ${name}=${val} to pass it)`}`);
    process.exit(1);
  }
  return val;
};

const hasFlag = (name: string): boolean => args.includes(name);

const parsePositiveInt = (name: string): number | undefined => {
  const raw = flagValue(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`Invalid ${name}: expected a positive integer, got "${raw}"`);
    process.exit(1);
  }
  return n;
};

if (command === "ci") {
  const targetDir = args[1] && !args[1].startsWith("-") ? args[1] : ".";
  const url = flagValue("--url");
  const token = flagValue("--token");
  const name = flagValue("--name");
  const runner = flagValue("--runner") as RunnerKind | undefined;
  const mode = flagValue("--mode") as RunMode | undefined;
  const filesRaw = flagValue("--files");
  const filter = flagValue("--filter");
  const shards = parsePositiveInt("--shards");
  const isolation = flagValue("--isolation") as IsolationMode | undefined;
  const timeoutMs = parsePositiveInt("--timeout-ms");
  const gitUrl = flagValue("--git-url");
  const ref = flagValue("--ref");
  const externalRef = flagValue("--external-ref");
  const noCache = hasFlag("--no-cache");
  const keepWorkspace = hasFlag("--keep-workspace");
  const asJson = hasFlag("--json");

  const files = filesRaw
    ? filesRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  try {
    const result = await runRemoteCi({
      dir: targetDir,
      ...(url ? { url } : {}),
      ...(token ? { token } : {}),
      ...(name ? { name } : {}),
      ...(runner ? { runner } : {}),
      ...(mode ? { mode } : {}),
      ...(files && files.length > 0 ? { files } : {}),
      ...(filter ? { filter } : {}),
      ...(shards !== undefined ? { shards } : {}),
      ...(isolation ? { isolation } : {}),
      ...(noCache ? { noCache: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(externalRef ? { externalRef } : {}),
      ...(gitUrl ? { gitUrl } : {}),
      ...(ref ? { ref } : {}),
      ...(keepWorkspace ? { keepWorkspace: true } : {}),
    });

    emitGithubActionsOutputs(result);

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatCiConsoleReport(result));
    }

    if (!result.run.ok) process.exit(1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[testfaf] ${message}`);
    if (process.env.GITHUB_ACTIONS === "true") {
      const escaped = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
      console.log(`::error title=testfaf ci::${escaped}`);
    }
    process.exit(1);
  }
} else if (command === "serve") {
  const [Effect, Layer, { defaultTestfafConfig }, { makeServerLayer }] = await Promise.all([
    import("effect/Effect"),
    import("effect/Layer"),
    import("./config.ts"),
    import("./server.ts"),
  ]);
  const host = flagValue("--host");
  const portRaw = flagValue("--port");
  const dataDir = flagValue("--data-dir");
  const cfg = defaultTestfafConfig({
    ...(host ? { host } : {}),
    ...(portRaw ? { port: Number(portRaw) } : {}),
    ...(dataDir ? { dataDir } : {}),
  });

  console.log(
    `[testfaf] listening on http://${cfg.host}:${cfg.port} (MCP: /mcp, OpenAPI: /openapi.json, data: ${cfg.dataDir})`,
  );

  await Effect.runPromise(
    Layer.launch(makeServerLayer(cfg)) as import("effect/Effect").Effect<never, unknown>,
  );
} else if (command === "upload") {
  const targetDir = args[1];
  if (!targetDir) {
    console.error("Usage: testfaf upload <dir> [--runner <kind>]");
    process.exit(1);
  }
  const [Effect, { makeCoreServicesLayer }, { TestOrchestrator }] = await Promise.all([
    import("effect/Effect"),
    import("./server.ts"),
    import("./services/orchestrator.ts"),
  ]);
  const runner = flagValue("--runner") as RunnerKind | undefined;
  const program = Effect.gen(function* () {
    const orchestrator = yield* TestOrchestrator;
    return yield* orchestrator.uploadTest({
      sourceDir: Path.resolve(targetDir),
      ...(runner ? { runner } : {}),
    });
  }).pipe(Effect.provide(makeCoreServicesLayer()));

  const res = await Effect.runPromise(program);
  console.log(JSON.stringify(res, null, 2));
} else if (command === "run") {
  const targetDir = args[1];
  if (!targetDir) {
    console.error(
      "Usage: testfaf run <dir> [--shards N] [--runner <kind>] [--isolation process|namespace|firecracker] [--no-cache] [--filter <pattern>]",
    );
    process.exit(1);
  }
  const [Effect, { makeCoreServicesLayer }, { TestOrchestrator }] = await Promise.all([
    import("effect/Effect"),
    import("./server.ts"),
    import("./services/orchestrator.ts"),
  ]);
  const shardsRaw = flagValue("--shards");
  const runner = flagValue("--runner") as RunnerKind | undefined;
  const isolation = flagValue("--isolation") as IsolationMode | undefined;
  const filter = flagValue("--filter");
  const noCache = hasFlag("--no-cache");

  const program = Effect.gen(function* () {
    const orchestrator = yield* TestOrchestrator;
    const uploaded = yield* orchestrator.uploadTest({
      sourceDir: Path.resolve(targetDir),
      ...(runner ? { runner } : {}),
    });
    const run = yield* orchestrator.runTest({
      workspaceId: uploaded.workspaceId,
      ...(shardsRaw ? { shards: Number(shardsRaw) } : {}),
      ...(runner ? { runner } : {}),
      ...(isolation ? { isolation } : {}),
      ...(filter ? { filter } : {}),
      ...(noCache ? { noCache } : {}),
    });
    return { uploaded, run };
  }).pipe(Effect.provide(makeCoreServicesLayer()));

  const { uploaded, run } = await Effect.runPromise(program);
  console.log(
    JSON.stringify(
      {
        workspaceId: uploaded.workspaceId,
        runner: run.runner,
        ok: run.ok,
        ...(run.message ? { message: run.message } : {}),
        passed: run.passed,
        failed: run.failed,
        skipped: run.skipped,
        shards: run.shards.length,
        cachedShards: run.cachedShards,
        ...(run.quarantined ? { quarantined: run.quarantined } : {}),
        wallTimeMs: run.wallTimeMs,
        summedShardMs: run.summedShardMs,
        speedup:
          run.wallTimeMs > 0
            ? Number((run.summedShardMs / run.wallTimeMs).toFixed(2))
            : 1,
      },
      null,
      2,
    ),
  );
  if (!run.ok) process.exit(1);
} else if (command === "quarantine") {
  const sub = args[1];
  const baseUrl = (flagValue("--url") || process.env.TESTFAF_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");

  const callJson = async (method: string, path: string, token: string | undefined, body?: unknown) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      const msg = typeof parsed.error === "string" ? parsed.error : text || `HTTP ${res.status}`;
      console.error(`[testfaf] ${method} ${path} failed (${res.status}): ${msg}`);
      process.exit(1);
    }
    return parsed;
  };

  if (sub === "list") {
    const params = new URLSearchParams();
    const repo = flagValue("--repo");
    const runner = flagValue("--runner");
    const status = flagValue("--status");
    if (repo) params.set("repoId", repo);
    if (runner) params.set("runner", runner);
    if (status) params.set("status", status);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const token = flagValue("--token") || process.env.TESTFAF_ADMIN_TOKEN || process.env.TESTFAF_API_TOKEN;
    const data = await callJson("GET", `/v0/quarantine${qs}`, token);
    console.log(JSON.stringify(data, null, 2));
  } else if (sub === "add" || sub === "remove") {
    const repoId = flagValue("--repo");
    const runner = flagValue("--runner") as RunnerKind | undefined;
    const file = flagValue("--file");
    const reason = flagValue("--reason");
    const adminToken = flagValue("--admin-token") || process.env.TESTFAF_ADMIN_TOKEN;
    if (!repoId || !runner || !file || !reason) {
      console.error(
        `Usage: testfaf quarantine ${sub} --repo <repoId> --runner <kind> --file <path> --reason <text> [--url <url>] [--admin-token <token>]`,
      );
      process.exit(1);
    }
    const endpoint = sub === "add" ? "/v0/quarantine" : "/v0/unquarantine";
    const data = await callJson("POST", endpoint, adminToken, { repoId, runner, file, reason });
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.error(
      `Usage:
  testfaf quarantine list [--repo <repoId>] [--runner <kind>] [--status proposed|quarantined] [--url <url>] [--token <token>]
  testfaf quarantine add --repo <repoId> --runner <kind> --file <path> --reason <text> [--url <url>] [--admin-token <token>]
  testfaf quarantine remove --repo <repoId> --runner <kind> --file <path> --reason <text> [--url <url>] [--admin-token <token>]`,
    );
    process.exit(1);
  }
} else {
  console.log(`testfaf v0 — fast, sharded, snapshot-cached test API & MCP

Commands:
  testfaf ci [dir] [--url http://127.0.0.1:8787] [--token <token>] [--shards N] [--runner <kind>] [--filter <pat>] [--no-cache] [--external-ref <version>] [--json]
  testfaf serve [--host 127.0.0.1] [--port 8787] [--data-dir <path>]
  testfaf upload <dir> [--runner <kind>]
  testfaf run <dir> [--shards N] [--runner <kind>] [--no-cache] [--filter <pat>]
  testfaf quarantine <list|add|remove> [--url http://127.0.0.1:8787] [--admin-token <token>]
`);
}
