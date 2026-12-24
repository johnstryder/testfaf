import { expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import {
  buildBalancingFixture,
  formatBalancingSummary,
  generateLogNormalDurations,
  writeBunBalancingProject,
} from "../bench/run-language-benchmarks.ts";
import { makeCoreServicesLayer } from "../src/server.ts";
import { TestOrchestrator } from "../src/services/orchestrator.ts";
import { imbalanceOf, planShards } from "../src/services/shard-balance.ts";

test("generateLogNormalDurations is deterministic for a given seed and varies across seeds", () => {
  const a = generateLogNormalDurations({ count: 200, medianMs: 150, sigma: 1, seed: 42 });
  const b = generateLogNormalDurations({ count: 200, medianMs: 150, sigma: 1, seed: 42 });
  const c = generateLogNormalDurations({ count: 200, medianMs: 150, sigma: 1, seed: 99 });

  expect(a).toEqual(b);
  expect(a).not.toEqual(c);
  expect(a).toHaveLength(200);
  expect(a.every((ms) => Number.isInteger(ms) && ms >= 1)).toBe(true);

  const sorted = [...a].sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const max = sorted[sorted.length - 1]!;
  // Median should be in the ballpark of 150ms, and sigma=1 produces a heavy right tail.
  expect(median).toBeGreaterThan(80);
  expect(median).toBeLessThan(260);
  expect(max).toBeGreaterThan(median * 4);
});

test("buildBalancingFixture produces sorted paths and clusters slow files at the end in clustered mode", () => {
  const uniform = buildBalancingFixture({ count: 200, medianMs: 150, sigma: 1, seed: 42, clustered: false });
  expect(uniform).toHaveLength(200);
  const uniformPaths = uniform.map((e) => e.path);
  expect(uniformPaths).toEqual([...uniformPaths].sort());

  const clustered = buildBalancingFixture({ count: 200, medianMs: 150, sigma: 1, seed: 42, clustered: true });
  expect(clustered).toHaveLength(200);
  const clusteredPaths = clustered.map((e) => e.path);
  expect(clusteredPaths).toEqual([...clusteredPaths].sort());

  const unitFiles = clustered.filter((e) => !e.path.includes("/z_e2e/"));
  const e2eFiles = clustered.filter((e) => e.path.includes("/z_e2e/"));
  expect(e2eFiles.length).toBe(20);
  expect(unitFiles.length).toBe(180);

  // Every e2e file sorts strictly after every unit file.
  const lastUnitPath = unitFiles[unitFiles.length - 1]!.path;
  const firstE2ePath = e2eFiles[0]!.path;
  expect(lastUnitPath < firstE2ePath).toBe(true);

  // Every clustered e2e file is at least as slow as the slowest unit file.
  const maxUnitMs = Math.max(...unitFiles.map((e) => e.durationMs));
  const minE2eMs = Math.min(...e2eFiles.map((e) => e.durationMs));
  expect(minE2eMs).toBeGreaterThanOrEqual(maxUnitMs);

  // Small counts (e.g. Docker warm-up --files 2) still work cleanly.
  const tiny = buildBalancingFixture({ count: 2, medianMs: 150, sigma: 1, seed: 42, clustered: true });
  expect(tiny).toHaveLength(2);
  expect(tiny.map((e) => e.path)).toEqual([...tiny.map((e) => e.path)].sort());
});

test("LPT improves max/mean and wall time over round-robin on both uniform and clustered 200-file fixtures", () => {
  for (const clustered of [false, true]) {
    const entries = buildBalancingFixture({ count: 200, medianMs: 150, sigma: 1, seed: 42, clustered });
    const files = entries.map((e) => e.path);
    const estimates = new Map(entries.map((e) => [e.path, e.durationMs]));

    const rrPlan = planShards({ files, count: 16, estimates: new Map(), layout: new Map() });
    const rrLayout = new Map<string, number>();
    rrPlan.buckets.forEach((b, idx) => b.forEach((f) => rrLayout.set(f, idx)));

    const lptPlan = planShards({ files, count: 16, estimates, layout: rrLayout });
    expect(lptPlan.repacked).toBe(true);

    const shardLoads = (buckets: ReadonlyArray<ReadonlyArray<string>>) =>
      buckets.map((b) => b.reduce((sum, f) => sum + (estimates.get(f) ?? 0), 0));

    const rrLoads = shardLoads(rrPlan.buckets);
    const lptLoads = shardLoads(lptPlan.buckets);
    const rrImb = imbalanceOf(rrLoads, Object.fromEntries(estimates))!;
    const lptImb = imbalanceOf(lptLoads, Object.fromEntries(estimates))!;

    expect(rrImb.maxOverMean).toBeGreaterThan(1.25);
    expect(lptImb.maxOverMean).toBeLessThan(rrImb.maxOverMean);
    expect(Math.max(...lptLoads)).toBeLessThan(Math.max(...rrLoads));
  }
});

test("formatBalancingSummary reports max/mean and wall time for both round-robin and LPT", () => {
  const line = formatBalancingSummary(
    "JS/TS (Bun, log-normal)",
    { wallMs: 5000, maxOverMean: 1.52, tailWasteMs: 18000, floorMs: 1705 },
    { wallMs: 3500, maxOverMean: 1.12, tailWasteMs: 4200, floorMs: 1705 },
    2,
  );
  expect(line).toContain("RR");
  expect(line).toContain("LPT");
  expect(line).toContain("5000ms");
  expect(line).toContain("3500ms");
  expect(line).toContain("1.52");
  expect(line).toContain("1.12");
  expect(line).toContain("-30%");
});

test("writeBunBalancingProject runs end-to-end through TestOrchestrator (RR -> LPT -> cached)", async () => {
  const tmp = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-bench-bal-"));
  const projDir = Path.join(tmp, "proj");
  const dataDir = Path.join(tmp, "store");
  try {
    const entries = buildBalancingFixture({ count: 16, medianMs: 25, sigma: 1, seed: 42, clustered: true });
    writeBunBalancingProject(projDir, entries);

    const layer = makeCoreServicesLayer({ dataDir, maxConcurrency: 4, defaultTimeoutMs: 30000 });
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const orch = yield* TestOrchestrator;
        const up = yield* orch.uploadTest({ name: "bench-bal-test", sourceDir: projDir });
        const rr = yield* orch.runTest({
          workspaceId: up.workspaceId,
          runner: "bun",
          shards: 4,
          isolation: "process",
          noCache: true,
        });
        const lpt = yield* orch.runTest({
          workspaceId: up.workspaceId,
          runner: "bun",
          shards: 4,
          isolation: "process",
          noCache: false,
        });
        const cached = yield* orch.runTest({
          workspaceId: up.workspaceId,
          runner: "bun",
          shards: 4,
          isolation: "process",
          noCache: false,
        });
        return { rr, lpt, cached };
      }).pipe(Effect.provide(layer)),
    );

    expect(out.rr.ok).toBe(true);
    expect(out.lpt.ok).toBe(true);
    expect(out.cached.ok).toBe(true);
    expect(out.rr.totalTestsSelected).toBe(16);
    expect(out.rr.imbalance?.maxOverMean).toBeGreaterThanOrEqual(1);
    expect(out.lpt.imbalance?.maxOverMean).toBeGreaterThanOrEqual(1);
    expect(out.cached.cachedShards).toBe(4);
    expect(out.cached.executedShards).toBe(0);
  } finally {
    Fs.rmSync(tmp, { recursive: true, force: true });
  }
});
