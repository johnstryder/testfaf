import { expect, test } from "bun:test";
import {
  billedCostUsd,
  computeCostUsd,
  median,
  parseBlacksmithFilter,
  parseMarker,
  parseVitestJson,
  regressionTestsInDiff,
  summarize,
  type IterationResult,
  type LanePrice,
} from "../bench/head-to-head/lib.ts";
import { addBlacksmithPlugin, depotRunId } from "../bench/head-to-head/lanes/vendors.ts";

const perMinute: LanePrice = { machine: "m", usdPerMinute: 0.012, billingGranularitySec: 60, source: "s", basis: "b" };
const perSecond: LanePrice = { ...perMinute, billingGranularitySec: 1 };

test("median of odd and even samples", () => {
  expect(median([5, 1, 3])).toBe(3);
  expect(median([4, 1, 3, 2])).toBe(2.5);
  expect(median([])).toBe(0);
});

test("billed cost rounds up to the vendor's granularity, compute cost does not", () => {
  expect(billedCostUsd(perMinute, 7_000)).toBe(0.012);
  expect(billedCostUsd(perMinute, 61_000)).toBe(0.024);
  expect(billedCostUsd(perSecond, 7_000)).toBe(0.0014);
  expect(computeCostUsd(perMinute, 30_000)).toBe(0.006);
});

test("regression tests are the spec/test files a diff touches", () => {
  const diff = [
    "diff --git a/packages/reactivity/src/watch.ts b/packages/reactivity/src/watch.ts",
    "+++ b/packages/reactivity/src/watch.ts",
    "+++ b/packages/runtime-core/__tests__/apiWatch.spec.ts",
    "+++ /dev/null",
  ].join("\n");
  expect(regressionTestsInDiff(diff)).toEqual(["packages/runtime-core/__tests__/apiWatch.spec.ts"]);
});

test("vitest JSON report becomes repo-relative files and counts", () => {
  const raw = JSON.stringify({
    numTotalTests: 10,
    numFailedTests: 1,
    numFailedTestSuites: 0,
    success: false,
    testResults: [{ name: "/r/packages/b.spec.ts" }, { name: "/r/packages/a.spec.ts" }],
  });
  expect(parseVitestJson(raw, "/r")).toEqual({
    files: ["packages/a.spec.ts", "packages/b.spec.ts"],
    tests: 10,
    failed: 1,
    ok: false,
  });
});

test("remote logs carry the summary on the last H2H_RESULT line", () => {
  const log = `noise\n2026 H2H_RESULT {"files":["a.spec.ts"],"tests":3,"failed":0,"ok":true}\ntrailer`;
  expect(parseMarker(log)).toEqual({ files: ["a.spec.ts"], tests: 3, failed: 0, ok: true });
  expect(parseMarker("no marker here")).toBeNull();
});

test("Blacksmith plugin filter line", () => {
  expect(parseBlacksmithFilter("[blacksmith] filtered out 2 of 3 test files as unaffected, ran 1")).toEqual({
    filteredOut: 2,
    total: 3,
    ran: 1,
  });
});

test("Blacksmith plugin is registered once in a vitest config", () => {
  const cfg = "import { defineConfig } from 'vitest/config'\nimport x from 'y'\n\nexport default defineConfig({\n  test: {},\n})\n";
  const out = addBlacksmithPlugin(cfg);
  expect(out).toContain("import x from 'y'\nimport blacksmith from '@useblacksmith/vitest'\n");
  expect(out).toContain("defineConfig({\n  plugins: [blacksmith()],\n  test: {},");
  expect(addBlacksmithPlugin(out)).toBe(out);
});

test("Depot run id from CLI output", () => {
  expect(depotRunId("Run ID: r_abc123def\nhttps://depot.dev/orgs/o/runs/r_abc123def")).toBe("r_abc123def");
});

test("summarize takes medians, counts only canonical files and checks regression tests", () => {
  const run = (wallMs: number, files: Array<string>): IterationResult => ({
    ok: true,
    wallMs,
    billedMs: wallMs,
    filesExecuted: files,
    testsExecuted: files.length * 10,
    failedTests: 0,
  });
  const entry = summarize({
    lane: "vitest-changed",
    laneLabel: "vitest --changed",
    scenario: "leaf",
    runs: [run(3000, ["a.spec.ts", "helper.ts"]), run(1000, ["a.spec.ts"]), run(2000, ["a.spec.ts"])],
    canonicalFiles: ["a.spec.ts", "b.spec.ts", "c.spec.ts"],
    regressionTests: ["a.spec.ts"],
    price: perMinute,
  });
  expect(entry).toMatchObject({
    id: "vitest-changed:leaf",
    status: "ok",
    wallMs: 2000,
    testFilesTotal: 3,
    testFilesExecuted: 1,
    testFilesSkipped: 2,
    ranRegressionTests: true,
    costUsd: 0.012,
  });
  const unsafe = summarize({
    lane: "vitest-changed",
    laneLabel: "x",
    scenario: "leaf",
    runs: [run(1000, ["b.spec.ts"])],
    canonicalFiles: ["a.spec.ts", "b.spec.ts"],
    regressionTests: ["a.spec.ts"],
    price: perMinute,
  });
  expect(unsafe.ranRegressionTests).toBe(false);
});
