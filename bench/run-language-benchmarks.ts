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

interface BenchSpec {
  readonly id: string;
  readonly label: string;
  readonly runner: RunnerKind;
  readonly requiredBin: string;
  readonly setup: (dir: string, fileCount: number) => Promise<void> | void;
  readonly shards?: number;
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
}

const args = process.argv.slice(2);
const flagVal = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const FILE_COUNT = Number(flagVal("--files") ?? "16");
const REQUESTED_SHARDS = Number(
  flagVal("--shards") ?? String(Math.min(16, Math.max(4, Os.cpus().length))),
);
const ISOLATION = (flagVal("--isolation") ?? "process") as IsolationMode;
const ONLY = flagVal("--only")?.split(",").filter(Boolean) ?? null;
const BENCH_ROOT =
  flagVal("--work-dir") ??
  Path.resolve(import.meta.dir, "..", ".testfaf", "lang-bench");

const write = (root: string, rel: string, content: string) => {
  const abs = Path.join(root, rel);
  Fs.mkdirSync(Path.dirname(abs), { recursive: true });
  Fs.writeFileSync(abs, content, "utf-8");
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
    id: "rspec",
    label: "Ruby (RSpec)",
    runner: "rspec",
    requiredBin: "rspec",
    setup: (dir, n) => {
      write(dir, ".rspec", "--format progress\n");
      write(dir, "Gemfile", 'source "https://rubygems.org"\ngem "rspec"\n');
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `spec/mod_${i}_spec.rb`,
          `RSpec.describe "mod_${i}" do
  it "computes and sleeps" do
    sleep 0.15
    expect(${i} * 2).to eq(${i * 2})
  end
end
`,
        );
      }
    },
  },
  {
    id: "phpunit",
    label: "PHP (PHPUnit)",
    runner: "phpunit",
    requiredBin: "phpunit",
    setup: (dir, n) => {
      write(
        dir,
        "phpunit.xml",
        `<?xml version="1.0" encoding="UTF-8"?>
<phpunit>
  <testsuites>
    <testsuite name="bench">
      <directory>tests</directory>
    </testsuite>
  </testsuites>
</phpunit>
`,
      );
      for (let i = 1; i <= n; i++) {
        write(
          dir,
          `tests/Mod${i}Test.php`,
          `<?php
use PHPUnit\\Framework\\TestCase;

final class Mod${i}Test extends TestCase
{
    public function testCompute${i}(): void
    {
        usleep(150000);
        $this->assertSame(${i * 2}, ${i} * 2);
    }
}
`,
        );
      }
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
      console.error(`[bench] setting up ${spec.label}...`);
      await spec.setup(projDir, FILE_COUNT);

      const shards = spec.shards ?? REQUESTED_SHARDS;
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
      });
      console.error(
        `[bench] DONE ${spec.label}: serial=${r.serial.wallTimeMs}ms -> ${r.parallel.shards.length}-shard=${r.parallel.wallTimeMs}ms (${speedup}x) -> cached=${r.cached.wallTimeMs}ms`,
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

await main();
