#!/usr/bin/env bun
/**
 * Multi-language sharding & cache benchmark suite for `testfaf`.
 *
 * Generates realistic multi-file/multi-package projects across major languages
 * and measures:
 *   1. Serial baseline (1 shard, noCache)
 *   2. Parallel sharded run (N shards, cold)
 *   3. Warm content-addressed cache run (N shards, cached)
 *   4. Parallel speedup (serial / parallel) & cache speedup
 */
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { IsolationMode, RunnerKind } from "../src/schema.ts";
import { makeCoreServicesLayer } from "../src/server.ts";
import { TestOrchestrator } from "../src/services/orchestrator.ts";

export interface BalancingFixtureEntry {
  readonly path: string;
  readonly durationMs: number;
}

export interface BalancingRunMetrics {
  readonly wallMs: number;
  readonly maxOverMean: number;
  readonly tailWasteMs: number;
  readonly floorMs?: number;
}

export interface BalancingComparison {
  readonly seed: number;
  readonly medianMs: number;
  readonly sigma: number;
  readonly clustered: boolean;
  readonly roundRobin: BalancingRunMetrics;
  readonly lpt: BalancingRunMetrics;
  readonly wallDeltaPct: number;
}

interface BenchSpec {
  readonly id: string;
  readonly label: string;
  readonly runner: RunnerKind;
  readonly requiredBin: string;
  readonly setup: (dir: string, fileCount: number) => Promise<void> | void;
  readonly shards?: number;
  readonly defaultFiles?: number;
  readonly balancing?: { readonly clustered: boolean };
}

export interface BenchResult {
  readonly id: string;
  readonly label: string;
  readonly runner: RunnerKind;
  readonly status: "ok" | "skipped" | "failed";
  readonly reason?: string;
  readonly files: number;
  readonly passed: number;
  readonly failed: number;
  readonly serialMs: number;
  readonly parallelMs: number;
  readonly cachedMs: number;
  readonly shards: number;
  readonly speedup: number;
  readonly detectedRunner?: string;
  readonly maxOverMean?: number;
  readonly balancing?: BalancingComparison;
}

const args = process.argv.slice(2);
const flagVal = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const EXPLICIT_FILES = flagVal("--files");
const FILE_COUNT = Number(EXPLICIT_FILES ?? "16");
const REQUESTED_SHARDS = Number(
  flagVal("--shards") ?? String(Math.min(16, Math.max(4, Os.cpus().length))),
);
const ISOLATION = (flagVal("--isolation") ?? "process") as IsolationMode;
const ONLY = flagVal("--only")?.split(",").filter(Boolean) ?? null;
const SEED = Number(flagVal("--seed") ?? "42");
const MEDIAN_MS = Number(flagVal("--median-ms") ?? "150");
const SIGMA = Number(flagVal("--sigma") ?? "1");
const BENCH_ROOT =
  flagVal("--work-dir") ??
  Path.resolve(import.meta.dir, "..", ".testfaf", "lang-bench");

const write = (root: string, rel: string, content: string) => {
  const abs = Path.join(root, rel);
  Fs.mkdirSync(Path.dirname(abs), { recursive: true });
  Fs.writeFileSync(abs, content, "utf-8");
};

/** Deterministic 32-bit PRNG so seeded log-normal bench fixtures are reproducible. */
export const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * Generates `count` seeded log-normal per-file durations in ms:
 * `round(medianMs * exp(sigma * Z))` where `Z ~ N(0, 1)` via Box-Muller.
 */
export const generateLogNormalDurations = (opts: {
  readonly count: number;
  readonly medianMs?: number;
  readonly sigma?: number;
  readonly seed?: number;
  readonly minMs?: number;
  readonly maxMs?: number;
}): Array<number> => {
  const medianMs = opts.medianMs ?? 150;
  const sigma = opts.sigma ?? 1;
  const seed = opts.seed ?? 42;
  const minMs = opts.minMs ?? 1;
  const maxMs = opts.maxMs ?? 10_000;
  const rng = mulberry32(seed);
  const out: Array<number> = [];
  for (let i = 0; i < opts.count; i++) {
    const u1 = Math.max(1e-12, rng());
    const u2 = rng();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const ms = Math.round(medianMs * Math.exp(sigma * z));
    out.push(Math.max(minMs, Math.min(maxMs, ms)));
  }
  return out;
};

/**
 * Builds the file list and per-file durations for a shard-balancing benchmark.
 * When `clustered` is true, the slowest `slowFraction` (default 10%) of files are placed
 * under `test/z_e2e/` so they sort lexicographically at the end of the list, after `test/unit/`.
 * (`test/z_e2e/` avoids `test/e2e/`, which the detector reserves for Playwright.)
 */
export const buildBalancingFixture = (opts: {
  readonly count: number;
  readonly medianMs?: number;
  readonly sigma?: number;
  readonly seed?: number;
  readonly clustered?: boolean;
  readonly slowFraction?: number;
}): Array<BalancingFixtureEntry> => {
  const durations = generateLogNormalDurations({
    count: opts.count,
    ...(opts.medianMs !== undefined ? { medianMs: opts.medianMs } : {}),
    ...(opts.sigma !== undefined ? { sigma: opts.sigma } : {}),
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
  });
  const width = Math.max(3, String(opts.count).length);
  const pad = (n: number) => String(n).padStart(width, "0");

  if (!opts.clustered) {
    return durations.map((durationMs, i) => ({
      path: `test/mod_${pad(i + 1)}.test.ts`,
      durationMs,
    }));
  }

  const slowCount = Math.min(opts.count, Math.max(1, Math.round(opts.count * (opts.slowFraction ?? 0.1))));
  // Pick the indices of the `slowCount` largest durations (ties broken by earlier index)
  // while preserving relative draw order within each group.
  const slowIndices = new Set(
    durations
      .map((ms, idx) => ({ ms, idx }))
      .sort((a, b) => b.ms - a.ms || a.idx - b.idx)
      .slice(0, slowCount)
      .map((x) => x.idx),
  );
  const unitDurations: Array<number> = [];
  const e2eDurations: Array<number> = [];
  durations.forEach((ms, idx) => {
    if (slowIndices.has(idx)) e2eDurations.push(ms);
    else unitDurations.push(ms);
  });

  return [
    ...unitDurations.map((durationMs, i) => ({
      path: `test/unit/mod_${pad(i + 1)}.test.ts`,
      durationMs,
    })),
    ...e2eDurations.map((durationMs, i) => ({
      path: `test/z_e2e/slow_${pad(i + 1)}.test.ts`,
      durationMs,
    })),
  ];
};

export const writeBunBalancingProject = (
  dir: string,
  entries: ReadonlyArray<BalancingFixtureEntry>,
): void => {
  write(dir, "bunfig.toml", "[test]\n");
  entries.forEach((entry, i) => {
    write(
      dir,
      entry.path,
      `import { test, expect } from "bun:test";
test("balanced case ${i + 1} (${entry.durationMs}ms)", async () => {
  await Bun.sleep(${entry.durationMs});
  expect(${i + 1}).toBeGreaterThan(0);
});
`,
    );
  });
};

export const formatBalancingSummary = (
  label: string,
  rr: BalancingRunMetrics,
  lpt: BalancingRunMetrics,
  cachedMs: number,
): string => {
  const deltaPct =
    rr.wallMs > 0 ? Math.round(((lpt.wallMs - rr.wallMs) / rr.wallMs) * 100) : 0;
  const sign = deltaPct > 0 ? "+" : "";
  return `[bench] DONE ${label}: RR wall=${rr.wallMs}ms (max/mean=${rr.maxOverMean.toFixed(2)}) -> LPT wall=${lpt.wallMs}ms (max/mean=${lpt.maxOverMean.toFixed(2)}, ${sign}${deltaPct}%) -> cached=${cachedMs}ms`;
};

const runSync = (cmd: Array<string>, cwd: string) => {
  const res = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `Setup command failed (${cmd.join(" ")}): ${res.stderr.toString("utf-8").slice(0, 600)}`,
    );
  }
};

const SPECS: ReadonlyArray<BenchSpec> = [
  {
    id: "bun",
    label: "JS/TS (Bun)",
    runner: "bun",
    requiredBin: "bun",
    setup: (dir, n) => {
      write(dir, "bunfig.toml", "[test]\n");
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `src/mod_${i}.ts`,
          `export const work_${i} = (k: number) => { let s = 0; for (let j = 0; j < 200000; j++) s += (j * k) % 97; return s; };\n`,
        );
        write(
          dir,
          `test/mod_${i}.test.ts`,
          `import { test, expect } from "bun:test";
import { work_${i} } from "../src/mod_${i}.ts";
test("bun module ${i} compute + async io", async () => {
  await Bun.sleep(150);
  expect(work_${i}(${i})).toBeGreaterThan(0);
});
`,
        );
      }
    },
  },
  {
    id: "node-test",
    label: "JS (Node --test)",
    runner: "node-test",
    requiredBin: "node",
    setup: (dir, n) => {
      write(
        dir,
        "package.json",
        JSON.stringify({ name: "bench-node", type: "module", scripts: { test: "node --test" } }),
      );
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `test/mod_${i}.test.mjs`,
          `import test from "node:test";
import assert from "node:assert/strict";
test("node module ${i}", async () => {
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(${i} * 2, ${i * 2});
});
`,
        );
      }
    },
  },
  {
    id: "vitest",
    label: "TS (Vitest)",
    runner: "vitest",
    requiredBin: "bun",
    setup: (dir, n) => {
      write(
        dir,
        "package.json",
        JSON.stringify({
          name: "bench-vitest",
          type: "module",
          scripts: { test: "vitest run" },
          devDependencies: { vitest: "^3.1.1" },
        }),
      );
      write(dir, "vitest.config.ts", `export default { test: { pool: "forks" } };\n`);
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `test/v_${i}.test.ts`,
          `import { test, expect } from "vitest";
test("vitest spec ${i}", async () => {
  await new Promise((r) => setTimeout(r, 150));
  expect(${i} + ${i}).toBe(${i * 2});
});
`,
        );
      }
      runSync(["bun", "install", "--no-progress"], dir);
    },
  },
  {
    id: "jest",
    label: "JS (Jest)",
    runner: "jest",
    requiredBin: "bun",
    setup: (dir, n) => {
      write(
        dir,
        "package.json",
        JSON.stringify({
          name: "bench-jest",
          scripts: { test: "jest" },
          devDependencies: { jest: "^29.7.0" },
        }),
      );
      write(dir, "jest.config.js", `module.exports = { testEnvironment: "node" };\n`);
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `test/j_${i}.test.js`,
          `test("jest spec ${i}", async () => {
  await new Promise((r) => setTimeout(r, 150));
  expect(${i} * 3).toBe(${i * 3});
});
`,
        );
      }
      runSync(["bun", "install", "--no-progress"], dir);
    },
  },
  {
    id: "pytest",
    label: "Python (pytest)",
    runner: "pytest",
    requiredBin: "pytest",
    setup: (dir, n) => {
      write(dir, "pyproject.toml", "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n");
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `tests/test_mod_${i}.py`,
          `import time

def test_compute_${i}():
    time.sleep(0.15)
    assert sum(range(${i} + 10)) == (${i} + 9) * (${i} + 10) // 2
`,
        );
      }
    },
  },
  {
    id: "go-test",
    label: "Go (go test)",
    runner: "go-test",
    requiredBin: "go",
    setup: (dir, n) => {
      write(dir, "go.mod", "module example.com/testfafbench\n\ngo 1.21\n");
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `pkg/m${i}/calc_test.go`,
          `package m${i}

import (
	"testing"
	"time"
)

func TestCalc${i}(t *testing.T) {
	time.Sleep(150 * time.Millisecond)
	if ${i}*${i} != ${i * i} {
		t.Fatalf("math broke")
	}
}
`,
        );
      }
    },
  },
  {
    id: "rust",
    label: "Rust (cargo-nextest)",
    runner: "cargo-nextest",
    requiredBin: "cargo-nextest",
    shards: Math.min(8, REQUESTED_SHARDS),
    setup: (dir, n) => {
      write(
        dir,
        "Cargo.toml",
        `[package]
name = "testfaf-bench"
version = "0.1.0"
edition = "2021"
`,
      );
      write(dir, "src/lib.rs", "pub fn square(x: u64) -> u64 { x * x }\n");
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `tests/t_${i}.rs`,
          `use std::time::Duration;
#[test]
fn test_case_${i}() {
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(testfaf_bench::square(${i}), ${i * i});
}
`,
        );
      }
      // Pre-compile & archive once (eliminates Cargo target/ lock across parallel shards!)
      runSync(["cargo", "nextest", "archive", "--archive-file", "target/nextest.tar.zst"], dir);
    },
  },
  {
    id: "cpp-ctest",
    label: "C/C++ (CMake CTest)",
    runner: "ctest",
    requiredBin: "ctest",
    setup: (dir, n) => {
      const cmakeLines = [
        "cmake_minimum_required(VERSION 3.16)",
        "project(testfaf_cpp CXX)",
        "enable_testing()",
      ];
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `tests/case_${i}_test.cpp`,
          `#include <cassert>
#include <chrono>
#include <thread>
int main() {
  std::this_thread::sleep_for(std::chrono::milliseconds(150));
  assert(${i} * 7 == ${i * 7});
  return 0;
}
`,
        );
        cmakeLines.push(`add_executable(case_${i}_test tests/case_${i}_test.cpp)`);
        cmakeLines.push(`add_test(NAME case_${i}_test COMMAND case_${i}_test)`);
      }
      write(dir, "CMakeLists.txt", `${cmakeLines.join("\n")}\n`);
      // Pre-compile once (simulating warm C/C++ build snapshot)
      runSync(["cmake", "-S", ".", "-B", "build"], dir);
      runSync(["cmake", "--build", "build", "-j", String(Math.min(16, Os.cpus().length))], dir);
    },
  },
  {
    id: "java-maven",
    label: "Java (Maven JUnit 5)",
    runner: "maven",
    requiredBin: "mvn",
    shards: Math.min(8, REQUESTED_SHARDS),
    setup: (dir, n) => {
      const count = Math.min(n, 8);
      write(
        dir,
        "pom.xml",
        `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.testfaf</groupId>
  <artifactId>bench</artifactId>
  <version>0.1.0</version>
  <properties>
    <maven.compiler.source>21</maven.compiler.source>
    <maven.compiler.target>21</maven.compiler.target>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>5.10.2</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.2.5</version>
      </plugin>
    </plugins>
  </build>
</project>
`,
      );
      for (let i = 1; i <= count; i++) {
        write(
          dir,
          `src/test/java/com/testfaf/Case${i}Test.java`,
          `package com.testfaf;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

public class Case${i}Test {
  @Test
  void runsFast() throws Exception {
    Thread.sleep(150);
    assertEquals(${i * 4}, ${i} * 4);
  }
}
`,
        );
      }
      // Pre-compile & download JUnit once (simulating warm Maven repo snapshot)
      runSync(["mvn", "-B", "test-compile"], dir);
    },
  },
  {
    id: "playwright",
    label: "E2E (Playwright Chromium)",
    runner: "playwright",
    requiredBin: "bun",
    shards: Math.min(8, REQUESTED_SHARDS),
    setup: (dir, n) => {
      const count = Math.min(n, 8);
      write(
        dir,
        "package.json",
        JSON.stringify({
          name: "bench-playwright",
          type: "module",
          devDependencies: { "@playwright/test": "^1.50.0" },
        }),
      );
      write(
        dir,
        "playwright.config.ts",
        `import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  use: { headless: true },
});
`,
      );
      for (let i = 1; i <= count; i++) {
        write(
          dir,
          `e2e/flow_${i}.spec.ts`,
          `import { test, expect } from "@playwright/test";
test("browser flow ${i}", async ({ page }) => {
  await page.setContent("<h1>Flow ${i}</h1><button id='b'>Click</button><script>b.onclick=()=>b.textContent='Done ${i}'</script>");
  await page.click("#b");
  await expect(page.locator("#b")).toHaveText("Done ${i}");
});
`,
        );
      }
      runSync(["bun", "install", "--no-progress"], dir);
      runSync([Path.join(dir, "node_modules", ".bin", "playwright"), "install", "chromium"], dir);
    },
  },
  {
    id: "zig",
    label: "Zig (zig build test)",
    runner: "zig-test",
    requiredBin: "zig",
    shards: 1,
    setup: (dir, n) => {
      write(
        dir,
        "build.zig",
        `const std = @import("std");
pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const unit_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
        }),
    });
    const run_unit_tests = b.addRunArtifact(unit_tests);
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&run_unit_tests.step);
}
`,
      );
      const tests: Array<string> = ['const std = @import("std");'];
      for (let i = 1; i <= n; i++) {
        tests.push(`test "zig case ${i}" { try std.testing.expectEqual(@as(u32, ${i * 5}), ${i} * 5); }`);
      }
      write(dir, "src/main.zig", `${tests.join("\n")}\n`);
    },
  },
  {
    id: "bun-lognormal",
    label: "JS/TS (Bun, log-normal)",
    runner: "bun",
    requiredBin: "bun",
    defaultFiles: 200,
    balancing: { clustered: false },
    setup: (dir, n) => {
      writeBunBalancingProject(
        dir,
        buildBalancingFixture({
          count: n,
          medianMs: MEDIAN_MS,
          sigma: SIGMA,
          seed: SEED,
          clustered: false,
        }),
      );
    },
  },
  {
    id: "bun-lognormal-clustered",
    label: "JS/TS (Bun, log-normal + clustered e2e/)",
    runner: "bun",
    requiredBin: "bun",
    defaultFiles: 200,
    balancing: { clustered: true },
    setup: (dir, n) => {
      writeBunBalancingProject(
        dir,
        buildBalancingFixture({
          count: n,
          medianMs: MEDIAN_MS,
          sigma: SIGMA,
          seed: SEED,
          clustered: true,
        }),
      );
    },
  },
];

const main = async () => {
  Fs.mkdirSync(BENCH_ROOT, { recursive: true });
  const dataDir = Path.join(BENCH_ROOT, "store");
  Fs.rmSync(dataDir, { recursive: true, force: true });

  const layer = makeCoreServicesLayer({
    dataDir,
    maxConcurrency: Math.max(16, REQUESTED_SHARDS),
    defaultTimeoutMs: 120000,
  });

  const results: Array<BenchResult> = [];

  for (const spec of SPECS) {
    if (ONLY && !ONLY.includes(spec.id)) continue;

    if (!Bun.which(spec.requiredBin)) {
      results.push({
        id: spec.id,
        label: spec.label,
        runner: spec.runner,
        status: "skipped",
        reason: `missing binary: ${spec.requiredBin}`,
        files: 0,
        passed: 0,
        failed: 0,
        serialMs: 0,
        parallelMs: 0,
        cachedMs: 0,
        shards: 0,
        speedup: 0,
      });
      continue;
    }

    const projDir = Path.join(BENCH_ROOT, "projects", spec.id);
    Fs.rmSync(projDir, { recursive: true, force: true });
    Fs.mkdirSync(projDir, { recursive: true });

    try {
      const fileCount =
        EXPLICIT_FILES !== undefined ? FILE_COUNT : (spec.defaultFiles ?? FILE_COUNT);
      console.error(`[bench] setting up ${spec.label} (${fileCount} files)...`);
      await spec.setup(projDir, fileCount);

      const shards = spec.shards ?? REQUESTED_SHARDS;

      if (spec.balancing) {
        const bal = await Effect.runPromise(
          Effect.gen(function* () {
            const orch = yield* TestOrchestrator;
            const up = yield* orch.uploadTest({
              name: `bench-${spec.id}`,
              sourceDir: projDir,
            });

            // Run 1 (noCache: true, empty duration history) -> round-robin in sorted path order,
            // while recording per-file timings into `file_durations` for this repoId.
            const roundRobin = yield* orch.runTest({
              workspaceId: up.workspaceId,
              runner: spec.runner,
              shards,
              isolation: ISOLATION,
              noCache: true,
              timeoutMs: 120000,
            });

            // Run 2 (noCache: false, learned durations present, RR shards uncached) -> LPT repack.
            const lpt = yield* orch.runTest({
              workspaceId: up.workspaceId,
              runner: spec.runner,
              shards,
              isolation: ISOLATION,
              noCache: false,
              timeoutMs: 120000,
            });

            // Run 3 -> warm cache hit on the LPT split.
            const cached = yield* orch.runTest({
              workspaceId: up.workspaceId,
              runner: spec.runner,
              shards,
              isolation: ISOLATION,
              noCache: false,
              timeoutMs: 120000,
            });

            return { up, roundRobin, lpt, cached };
          }).pipe(Effect.provide(layer)),
        );

        if (!bal.roundRobin.ok || !bal.lpt.ok) {
          const failedRun = !bal.roundRobin.ok ? bal.roundRobin : bal.lpt;
          const firstErr =
            failedRun.shards.find((s) => !s.ok)?.stderr.slice(0, 300) ??
            failedRun.shards.find((s) => !s.ok)?.stdout.slice(0, 300) ??
            "unknown failure";
          results.push({
            id: spec.id,
            label: spec.label,
            runner: spec.runner,
            status: "failed",
            reason: firstErr.trim(),
            files: failedRun.totalTestsSelected,
            passed: failedRun.passed,
            failed: failedRun.failed,
            serialMs: 0,
            parallelMs: failedRun.wallTimeMs,
            cachedMs: bal.cached.wallTimeMs,
            shards: failedRun.shards.length,
            speedup: 0,
            detectedRunner: bal.up.detected.kind,
          });
          continue;
        }

        const toMetrics = (run: typeof bal.roundRobin): BalancingRunMetrics => ({
          wallMs: run.wallTimeMs,
          maxOverMean: run.imbalance?.maxOverMean ?? 1,
          tailWasteMs: run.imbalance?.tailWasteMs ?? 0,
          ...(run.imbalance?.floorMs !== undefined ? { floorMs: run.imbalance.floorMs } : {}),
        });
        const rrMetrics = toMetrics(bal.roundRobin);
        const lptMetrics = toMetrics(bal.lpt);
        const wallDeltaPct =
          rrMetrics.wallMs > 0
            ? Math.round(((lptMetrics.wallMs - rrMetrics.wallMs) / rrMetrics.wallMs) * 100)
            : 0;
        const speedup =
          lptMetrics.wallMs > 0
            ? Number((rrMetrics.wallMs / lptMetrics.wallMs).toFixed(2))
            : 1;

        results.push({
          id: spec.id,
          label: spec.label,
          runner: spec.runner,
          status: "ok",
          files: bal.lpt.totalTestsSelected,
          passed: bal.lpt.passed,
          failed: bal.lpt.failed,
          serialMs: 0,
          parallelMs: lptMetrics.wallMs,
          cachedMs: bal.cached.wallTimeMs,
          shards: bal.lpt.shards.length,
          speedup,
          detectedRunner: bal.up.detected.kind,
          maxOverMean: lptMetrics.maxOverMean,
          balancing: {
            seed: SEED,
            medianMs: MEDIAN_MS,
            sigma: SIGMA,
            clustered: spec.balancing.clustered,
            roundRobin: rrMetrics,
            lpt: lptMetrics,
            wallDeltaPct,
          },
        });
        console.error(
          formatBalancingSummary(spec.label, rrMetrics, lptMetrics, bal.cached.wallTimeMs),
        );
        continue;
      }

      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const orch = yield* TestOrchestrator;
          const up = yield* orch.uploadTest({
            name: `bench-${spec.id}`,
            sourceDir: projDir,
          });

          const serial = yield* orch.runTest({
            workspaceId: up.workspaceId,
            runner: spec.runner,
            shards: 1,
            isolation: ISOLATION,
            noCache: true,
            timeoutMs: 120000,
          });

          const parallel = yield* orch.runTest({
            workspaceId: up.workspaceId,
            runner: spec.runner,
            shards,
            isolation: ISOLATION,
            noCache: false,
            timeoutMs: 120000,
          });

          const cached = yield* orch.runTest({
            workspaceId: up.workspaceId,
            runner: spec.runner,
            shards,
            isolation: ISOLATION,
            noCache: false,
            timeoutMs: 120000,
          });

          return { up, serial, parallel, cached };
        }).pipe(Effect.provide(layer)),
      );

      if (!r.parallel.ok) {
        const firstErr =
          r.parallel.shards.find((s) => !s.ok)?.stderr.slice(0, 300) ??
          r.parallel.shards.find((s) => !s.ok)?.stdout.slice(0, 300) ??
          "unknown failure";
        results.push({
          id: spec.id,
          label: spec.label,
          runner: spec.runner,
          status: "failed",
          reason: firstErr.trim(),
          files: r.parallel.totalTestsSelected,
          passed: r.parallel.passed,
          failed: r.parallel.failed,
          serialMs: r.serial.wallTimeMs,
          parallelMs: r.parallel.wallTimeMs,
          cachedMs: r.cached.wallTimeMs,
          shards: r.parallel.shards.length,
          speedup: 0,
          detectedRunner: r.up.detected.kind,
        });
        continue;
      }

      const speedup =
        r.parallel.wallTimeMs > 0
          ? Number((r.serial.wallTimeMs / r.parallel.wallTimeMs).toFixed(2))
          : 1;

      results.push({
        id: spec.id,
        label: spec.label,
        runner: spec.runner,
        status: "ok",
        files: r.parallel.totalTestsSelected,
        passed: r.parallel.passed,
        failed: r.parallel.failed,
        serialMs: r.serial.wallTimeMs,
        parallelMs: r.parallel.wallTimeMs,
        cachedMs: r.cached.wallTimeMs,
        shards: r.parallel.shards.length,
        speedup,
        detectedRunner: r.up.detected.kind,
        ...(r.parallel.imbalance !== undefined
          ? { maxOverMean: r.parallel.imbalance.maxOverMean }
          : {}),
      });
      const imbNote =
        r.parallel.imbalance !== undefined
          ? ` (max/mean=${r.parallel.imbalance.maxOverMean.toFixed(2)})`
          : "";
      console.error(
        `[bench] DONE ${spec.label}: serial=${r.serial.wallTimeMs}ms -> ${r.parallel.shards.length}-shard=${r.parallel.wallTimeMs}ms (${speedup}x)${imbNote} -> cached=${r.cached.wallTimeMs}ms`,
      );
    } catch (err) {
      results.push({
        id: spec.id,
        label: spec.label,
        runner: spec.runner,
        status: "failed",
        reason: err instanceof Error ? err.message.slice(0, 300) : String(err),
        files: 0,
        passed: 0,
        failed: 0,
        serialMs: 0,
        parallelMs: 0,
        cachedMs: 0,
        shards: 0,
        speedup: 0,
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        host: Os.hostname(),
        cpus: Os.cpus().length,
        arch: Os.arch(),
        isolation: ISOLATION,
        fileCount: FILE_COUNT,
        requestedShards: REQUESTED_SHARDS,
        timestamp: new Date().toISOString(),
        results,
      },
      null,
      2,
    ),
  );
};

if (import.meta.main) {
  await main();
}
