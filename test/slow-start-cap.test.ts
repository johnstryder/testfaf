import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { defaultTestfafConfig, makeTestfafConfigLayer, type TestfafConfigData } from "../src/config.ts";
import { SandboxBackend, type SandboxExecRequest, type SandboxExecResult } from "../src/sandbox/backend.ts";
import type { IsolationMode, RunnerKind } from "../src/schema.ts";
import { SqliteResultCacheLive } from "../src/services/cache.ts";
import {
  CALIBRATION_NOOP_FILTER,
  RunnerDetector,
  RunnerDetectorLive,
  SLOW_START_RUNNERS,
} from "../src/services/detector.ts";
import { SqliteFileDurationsLive } from "../src/services/durations.ts";
import { DependencyGraphLive } from "../src/services/graph.ts";
import { TestOrchestrator, TestOrchestratorLive } from "../src/services/orchestrator.ts";
import { capShardsByStartup, DEFAULT_MIN_WORK_PER_SHARD_RATIO, estimateTotalWorkMs } from "../src/services/shard-balance.ts";
import { LocalSnapshotStoreLive, TestfafDbLive } from "../src/services/snapshot-store.ts";

const tmpDirs: Array<string> = [];
const mkTmp = (prefix: string) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("capShardsByStartup and estimateTotalWorkMs", () => {
  test("caps shard count at floor(W / (k * s)) with default k = 1", () => {
    expect(DEFAULT_MIN_WORK_PER_SHARD_RATIO).toBe(1);
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: 500, startupMs: 2000 })).toBe(1);
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: 4500, startupMs: 2000 })).toBe(2);
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: 6000, startupMs: 2000 })).toBe(3);
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: 30000, startupMs: 2000 })).toBe(8);
  });

  test("respects custom minWorkRatio k", () => {
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: 6000, startupMs: 2000, minWorkRatio: 2 })).toBe(1);
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: 12000, startupMs: 2000, minWorkRatio: 2 })).toBe(3);
  });

  test("returns 1 when totalWorkMs is null (no history yet)", () => {
    expect(capShardsByStartup({ maxShards: 8, totalWorkMs: null, startupMs: 2000 })).toBe(1);
  });

  test("returns maxShards when startupMs or minWorkRatio is non-positive", () => {
    expect(capShardsByStartup({ maxShards: 6, totalWorkMs: 100, startupMs: 0 })).toBe(6);
    expect(capShardsByStartup({ maxShards: 6, totalWorkMs: 100, startupMs: 2000, minWorkRatio: 0 })).toBe(6);
  });

  test("estimateTotalWorkMs uses median of known files for unknown files and null when none known", () => {
    expect(estimateTotalWorkMs(["a", "b"], new Map())).toBeNull();
    const estimates = new Map([
      ["a", 100],
      ["b", 300],
      ["c", 900],
    ]);
    // Median of [100, 300, 900] is 300, so unknown "d" contributes 300 -> total 1600.
    expect(estimateTotalWorkMs(["a", "b", "c", "d"], estimates)).toBe(1600);
  });
});

describe("detector slow-start runners and calibration commands", () => {
  test("identifies JVM runners, Playwright, and dotnet-test as slow-start", () => {
    for (const r of ["maven", "gradle", "playwright", "dotnet-test"] as const) {
      expect(SLOW_START_RUNNERS.has(r)).toBe(true);
    }
    for (const r of ["bun", "vitest", "pytest", "go-test"] as const) {
      expect(SLOW_START_RUNNERS.has(r)).toBe(false);
    }
  });

  test("builds no-op calibration commands for maven, gradle, playwright, and dotnet-test", async () => {
    const rootDir = mkTmp("testfaf-cal-cmd-");
    const cmdOf = (runner: RunnerKind) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const detector = yield* RunnerDetector;
          return detector.buildCalibrationCommand({ rootDir, runner }).cmd.join(" ");
        }).pipe(Effect.provide(RunnerDetectorLive)),
      );

    expect(await cmdOf("maven")).toContain(`-Dtest=${CALIBRATION_NOOP_FILTER}`);
    expect(await cmdOf("gradle")).toContain(`--tests ${CALIBRATION_NOOP_FILTER}`);
    expect(await cmdOf("playwright")).toContain(`-g ${CALIBRATION_NOOP_FILTER}`);
    expect(await cmdOf("dotnet-test")).toContain(`FullyQualifiedName=${CALIBRATION_NOOP_FILTER}`);
  });
});

describe("orchestrator calibration shard and Option B shard cap", () => {
  const makeHarness = (
    handler: (req: SandboxExecRequest) => SandboxExecResult,
    configOverrides?: Partial<TestfafConfigData>,
  ) => {
    const dataDir = mkTmp("testfaf-optb-");
    const calls: Array<SandboxExecRequest> = [];
    const cfgLayer = makeTestfafConfigLayer({
      dataDir,
      maxConcurrency: 8,
      ...configOverrides,
    });
    const dbLayer = TestfafDbLive.pipe(Layer.provide(cfgLayer));
    const storeLayer = LocalSnapshotStoreLive.pipe(
      Layer.provide(Layer.mergeAll(cfgLayer, dbLayer, RunnerDetectorLive)),
    );
    const cacheLayer = SqliteResultCacheLive.pipe(Layer.provide(dbLayer));
    const durationsLayer = SqliteFileDurationsLive.pipe(Layer.provide(dbLayer));
    const fakeSandbox = Layer.succeed(SandboxBackend, {
      execute: (req) =>
        Effect.sync(() => {
          calls.push(req);
          return handler(req);
        }),
    });
    const orchLayer = TestOrchestratorLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          cfgLayer,
          storeLayer,
          RunnerDetectorLive,
          DependencyGraphLive,
          cacheLayer,
          fakeSandbox,
          durationsLayer,
        ),
      ),
    );
    const run = <A, E>(eff: Effect.Effect<A, E, TestOrchestrator>) =>
      Effect.runPromise(eff.pipe(Effect.provide(orchLayer)));

    return { dataDir, calls, run };
  };

  const isCalibrationCall = (req: SandboxExecRequest) => req.cmd.join(" ").includes(CALIBRATION_NOOP_FILTER);

  const mavenFiles = (count: number): Record<string, string> => {
    const files: Record<string, string> = { "pom.xml": "<project/>" };
    for (let i = 1; i <= count; i++) {
      files[`src/test/java/com/acme/T${i}Test.java`] = `package com.acme; class T${i}Test {}`;
    }
    return files;
  };

  const playwrightFiles = (count: number): Record<string, string> => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ devDependencies: { "@playwright/test": "^1.50.0" } }),
      "playwright.config.ts": "export default {};",
    };
    for (let i = 1; i <= count; i++) {
      files[`e2e/spec-${i}.spec.ts`] = `test("t${i}", async () => {});`;
    }
    return files;
  };

  const dotnetFiles = (count: number): Record<string, string> => {
    const files: Record<string, string> = { "App.Tests.csproj": "<Project/>" };
    for (let i = 1; i <= count; i++) {
      files[`Unit${i}Tests.cs`] = `public class Unit${i}Tests {}`;
    }
    return files;
  };

  test("calibrates once per (runner, isolation), caches s, and caps shards at floor(W / (k * s))", async () => {
    const startupMs = 2000;
    const perFileWorkMs = 1000; // 6 files => W = 6000ms => floor(6000 / (1 * 2000)) = 3 shards
    const { dataDir, calls, run } = makeHarness((req) => {
      if (isCalibrationCall(req)) {
        return {
          exitCode: 0,
          stdout: "[INFO] BUILD SUCCESS\n",
          stderr: "",
          durationMs: startupMs,
          timedOut: false,
        };
      }
      const n = req.shardFiles?.length ?? 1;
      return {
        exitCode: 0,
        stdout: `Tests run: ${n}, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n`,
        stderr: "",
        durationMs: startupMs + n * perFileWorkMs,
        timedOut: false,
      };
    });

    const res = await run(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({
          runner: "maven",
          repo: "acme/maven-cap",
          files: mavenFiles(6),
        });
        // Run 1: no duration history yet -> calibrates once, runs 1 shard, learns W = 6000ms.
        const r1 = yield* orch.runTest({ workspaceId: up.workspaceId, noCache: true });
        // Run 2: uses cached s = 2000ms and W = 6000ms -> capped at 3 shards (not 6 or 8).
        const r2 = yield* orch.runTest({ workspaceId: up.workspaceId, noCache: true });
        return { r1, r2 };
      }),
    );

    expect(res.r1.ok).toBe(true);
    expect(res.r1.shards.length).toBe(1);
    expect(res.r2.ok).toBe(true);
    expect(res.r2.shards.length).toBe(3);

    // Calibration ran exactly once for (maven, process).
    expect(calls.filter(isCalibrationCall).length).toBe(1);

    // Cached in SQLite under (runner, isolation).
    const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
    const row = db
      .query("SELECT startup_ms FROM runner_calibrations WHERE runner = ?1 AND isolation = ?2")
      .get("maven", "process") as { startup_ms: number } | null;
    db.close();
    expect(row?.startup_ms).toBe(startupMs);
  });

  test("honours explicit shards request even when Option B would cap lower", async () => {
    const startupMs = 3000;
    const { calls, run } = makeHarness((req) => {
      if (isCalibrationCall(req)) {
        return { exitCode: 0, stdout: "[INFO] BUILD SUCCESS\n", stderr: "", durationMs: startupMs, timedOut: false };
      }
      const n = req.shardFiles?.length ?? 1;
      return {
        exitCode: 0,
        stdout: `Tests run: ${n}, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n`,
        stderr: "",
        durationMs: startupMs + 50,
        timedOut: false,
      };
    });

    const explicit = await run(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({
          runner: "maven",
          repo: "acme/maven-explicit",
          files: mavenFiles(6),
        });
        return yield* orch.runTest({ workspaceId: up.workspaceId, shards: 5, noCache: true });
      }),
    );

    expect(explicit.ok).toBe(true);
    expect(explicit.shards.length).toBe(5);
    // No calibration shard needed when shards is explicitly requested.
    expect(calls.filter(isCalibrationCall).length).toBe(0);
  });

  test("respects minWorkPerShardRatio config k when capping shards", async () => {
    const startupMs = 2000;
    const perFileWorkMs = 1000; // W = 6000ms; with k = 2, floor(6000 / 4000) = 1
    const { run } = makeHarness(
      (req) => {
        if (isCalibrationCall(req)) {
          return { exitCode: 1, stdout: "", stderr: "No tests found", durationMs: startupMs, timedOut: false };
        }
        const n = req.shardFiles?.length ?? 1;
        return {
          exitCode: 0,
          stdout: `  ${n} passed (1.0s)\n`,
          stderr: "",
          durationMs: startupMs + n * perFileWorkMs,
          timedOut: false,
        };
      },
      { minWorkPerShardRatio: 2 },
    );

    const { r1, r2 } = await run(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({
          runner: "playwright",
          repo: "acme/pw-ratio",
          files: playwrightFiles(6),
        });
        const r1 = yield* orch.runTest({ workspaceId: up.workspaceId, noCache: true });
        const r2 = yield* orch.runTest({ workspaceId: up.workspaceId, noCache: true });
        return { r1, r2 };
      }),
    );

    expect(r1.ok).toBe(true);
    expect(r1.shards.length).toBe(1);
    expect(r2.ok).toBe(true);
    expect(r2.shards.length).toBe(1);
  });

  test("calibrates separately per (runner, isolation) pair", async () => {
    const startupByIso: Record<IsolationMode, number> = {
      process: 1000,
      namespace: 3000,
      firecracker: 2000,
      cloudflare: 4000,
    };
    const perFileWorkMs = 1000; // 6 files => W = 6000ms
    const { calls, run } = makeHarness((req) => {
      const s = startupByIso[req.isolation];
      if (isCalibrationCall(req)) {
        return {
          exitCode: 0,
          stdout: "No test matches the given testcase filter `FullyQualifiedName=__testfaf_calibration_noop__`",
          stderr: "",
          durationMs: s,
          timedOut: false,
        };
      }
      const n = req.shardFiles?.length ?? 1;
      return {
        exitCode: 0,
        stdout: `Passed!  - Failed:     0, Passed:     ${n}, Skipped:     0, Total:     ${n}`,
        stderr: "",
        durationMs: s + n * perFileWorkMs,
        timedOut: false,
      };
    });

    const { proc2, ns2 } = await run(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({
          runner: "dotnet-test",
          repo: "acme/dotnet-iso",
          files: dotnetFiles(6),
        });
        // Warm history on process (s = 1000ms, W = 6000ms -> 6 shards on run 2).
        yield* orch.runTest({ workspaceId: up.workspaceId, isolation: "process", noCache: true });
        const proc2 = yield* orch.runTest({ workspaceId: up.workspaceId, isolation: "process", noCache: true });
        // Switch isolation to namespace (s = 3000ms, W = 6000ms -> 2 shards).
        const ns2 = yield* orch.runTest({ workspaceId: up.workspaceId, isolation: "namespace", noCache: true });
        return { proc2, ns2 };
      }),
    );

    expect(proc2.shards.length).toBe(6);
    expect(ns2.shards.length).toBe(2);
    // Calibrated once for process and once for namespace.
    expect(calls.filter(isCalibrationCall).map((c) => c.isolation)).toEqual(["process", "namespace"]);
  });

  test("does not cache failed calibration (exit 127) and does not crash runTest", async () => {
    const { dataDir, calls, run } = makeHarness((req) => ({
      exitCode: 127,
      stdout: "",
      stderr: "[testfaf] mvn not found: install it to run these tests",
      durationMs: 5,
      timedOut: false,
    }));

    const res = await run(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({
          runner: "maven",
          repo: "acme/maven-missing",
          files: mavenFiles(3),
        });
        return yield* orch.runTest({ workspaceId: up.workspaceId, noCache: true });
      }),
    );

    expect(res.ok).toBe(false);
    expect(calls.filter(isCalibrationCall).length).toBe(1);
    const db = new Database(Path.join(dataDir, "testfaf.db"), { readonly: true });
    const row = db
      .query("SELECT startup_ms FROM runner_calibrations WHERE runner = ?1 AND isolation = ?2")
      .get("maven", "process");
    db.close();
    expect(row).toBeNull();
  });

  test("fast-start runners like bun do not run calibration shards and are not capped", async () => {
    const { calls, run } = makeHarness((req) => ({
      exitCode: 0,
      stdout: "1 pass\n",
      stderr: "",
      durationMs: 25,
      timedOut: false,
    }));

    const res = await run(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({
          runner: "bun",
          repo: "acme/bun-fast",
          files: {
            "package.json": "{}",
            "a.test.ts": "",
            "b.test.ts": "",
            "c.test.ts": "",
            "d.test.ts": "",
          },
        });
        return yield* orch.runTest({ workspaceId: up.workspaceId, noCache: true });
      }),
    );

    expect(res.ok).toBe(true);
    expect(res.shards.length).toBe(4);
    expect(calls.filter(isCalibrationCall).length).toBe(0);
  });

  test("defaultTestfafConfig exposes minWorkPerShardRatio with default 1", () => {
    const cfg = defaultTestfafConfig();
    expect(cfg.minWorkPerShardRatio).toBe(1);
  });
});
