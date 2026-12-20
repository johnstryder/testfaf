/** Pure parts of the head-to-head harness: parsing, statistics, cost and the published payload. */
import * as Path from "node:path";

export type LaneId =
  | "testfaf"
  | "vitest-changed"
  | "vitest-full"
  | "blacksmith-testbox"
  | "depot-ci"
  | "circleci-smarter";

export interface LanePrice {
  readonly machine: string;
  readonly usdPerMinute: number;
  readonly billingGranularitySec: number;
  readonly source: string;
  readonly basis: string;
}

export interface Pricing {
  readonly snapshotDate: string;
  readonly lanes: Readonly<Record<LaneId, LanePrice>>;
}

/** One timed iteration of one lane: the diff goes in, a verdict comes out. */
export interface IterationResult {
  readonly ok: boolean;
  /** From handing over the diff to having the verdict, as the agent waits for it. */
  readonly wallMs: number;
  /** What the vendor bills for this iteration; equals wallMs unless the lane knows better. */
  readonly billedMs: number;
  /** Test files that actually executed (repo-relative), or null when the lane cannot tell. */
  readonly filesExecuted: ReadonlyArray<string> | null;
  readonly testsExecuted: number | null;
  readonly failedTests: number | null;
  readonly note?: string;
}

export const median = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** List price for `billedMs`, rounded up to the vendor's billing granularity. */
export const billedCostUsd = (price: LanePrice, billedMs: number): number => {
  const unitMs = price.billingGranularitySec * 1000;
  const billedUnits = Math.max(1, Math.ceil(billedMs / unitMs));
  return round6(((billedUnits * unitMs) / 60_000) * price.usdPerMinute);
};

/** List price for the exact compute time, without rounding: how cost scales over many iterations. */
export const computeCostUsd = (price: LanePrice, billedMs: number): number =>
  round6((billedMs / 60_000) * price.usdPerMinute);

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Test files a unified diff adds or changes: the regression tests a correct selector must run. */
export const regressionTestsInDiff = (diff: string): Array<string> => {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m && /\.(spec|test)\.[cm]?[jt]sx?$/.test(m[1]!)) files.add(m[1]!);
  }
  return [...files].sort();
};

export interface VitestSummary {
  readonly files: Array<string>;
  readonly tests: number;
  readonly failed: number;
  readonly ok: boolean;
}

/** Vitest's `--reporter=json` output, with file paths made relative to `rootDir`. */
export const parseVitestJson = (raw: string, rootDir: string): VitestSummary => {
  const r = JSON.parse(raw) as {
    numTotalTests?: number;
    numFailedTests?: number;
    numFailedTestSuites?: number;
    success?: boolean;
    testResults?: Array<{ name: string }>;
  };
  const files = (r.testResults ?? []).map((t) => toRel(t.name, rootDir)).sort();
  const failed = r.numFailedTests ?? 0;
  return {
    files,
    tests: r.numTotalTests ?? 0,
    failed,
    ok: (r.success ?? failed === 0) && (r.numFailedTestSuites ?? 0) === 0,
  };
};

/** `vitest list --filesOnly --json` output as sorted repo-relative paths. */
export const parseVitestList = (raw: string, rootDir: string): Array<string> =>
  (JSON.parse(raw) as Array<{ file: string }>).map((e) => toRel(e.file, rootDir)).sort();

const toRel = (file: string, rootDir: string): string =>
  Path.isAbsolute(file) ? Path.relative(rootDir, file).split(Path.sep).join("/") : file;

/**
 * Remote lanes print one line `H2H_RESULT {json}` (see overlay/h2h-report.mjs) so their logs carry
 * the same summary a local vitest JSON report would.
 */
export const MARKER = "H2H_RESULT ";

export const parseMarker = (log: string): VitestSummary | null => {
  const line = log.split("\n").reverse().find((l) => l.includes(MARKER));
  if (!line) return null;
  try {
    const j = JSON.parse(line.slice(line.indexOf(MARKER) + MARKER.length)) as VitestSummary;
    return Array.isArray(j.files) ? j : null;
  } catch {
    return null;
  }
};

/** Blacksmith's plugin logs `[blacksmith] filtered out N of M test files as unaffected, ran K`. */
export const parseBlacksmithFilter = (
  log: string,
): { filteredOut: number; total: number; ran: number } | null => {
  const m = /\[blacksmith\] filtered out (\d+) of (\d+) test files? as unaffected, ran (\d+)/.exec(log);
  return m ? { filteredOut: Number(m[1]), total: Number(m[2]), ran: Number(m[3]) } : null;
};

export interface HeadToHeadEntry {
  readonly id: string;
  readonly lane: LaneId;
  readonly scenario: string;
  readonly label: string;
  readonly status: "ok" | "failed" | "skipped";
  readonly reason?: string;
  readonly reps: number;
  readonly wallMs: number;
  readonly wallMsRuns: ReadonlyArray<number>;
  /** The canonical unit suite (`vitest list --project unit*`) at the bench base. */
  readonly testFilesTotal: number;
  readonly testFilesExecuted: number | null;
  readonly testFilesSkipped: number | null;
  readonly testsExecuted: number | null;
  /** Did every regression test the fix adds or changes run? A selector that skips one is unsafe. */
  readonly ranRegressionTests: boolean | null;
  readonly costUsd: number;
  readonly computeCostUsd: number;
  readonly machine: string;
  readonly priceSource: string;
  readonly note?: string;
}

export interface SummarizeInput {
  readonly lane: LaneId;
  readonly laneLabel: string;
  readonly scenario: string;
  readonly runs: ReadonlyArray<IterationResult>;
  readonly canonicalFiles: ReadonlyArray<string>;
  readonly regressionTests: ReadonlyArray<string>;
  readonly price: LanePrice;
}

/** Collapses the repetitions of one lane on one scenario into one published row (medians). */
export const summarize = (input: SummarizeInput): HeadToHeadEntry => {
  const { runs, canonicalFiles, price } = input;
  const canonical = new Set(canonicalFiles);
  const wallMsRuns = runs.map((r) => Math.round(r.wallMs));
  const known = runs.filter((r) => r.filesExecuted !== null);
  const executedCounts = known.map((r) => r.filesExecuted!.filter((f) => canonical.has(f)).length);
  const testsCounts = runs.flatMap((r) => (r.testsExecuted === null ? [] : [r.testsExecuted]));
  const testFilesExecuted = executedCounts.length > 0 ? Math.round(median(executedCounts)) : null;
  const ranRegressionTests =
    known.length === 0
      ? null
      : known.every((r) => input.regressionTests.every((t) => r.filesExecuted!.includes(t)));
  const billed = median(runs.map((r) => r.billedMs));
  const notes = [...new Set(runs.flatMap((r) => (r.note ? [r.note] : [])))];
  return {
    id: `${input.lane}:${input.scenario}`,
    lane: input.lane,
    scenario: input.scenario,
    label: input.laneLabel,
    status: runs.length > 0 && runs.every((r) => r.ok) ? "ok" : "failed",
    reps: runs.length,
    wallMs: Math.round(median(wallMsRuns)),
    wallMsRuns,
    testFilesTotal: canonical.size,
    testFilesExecuted,
    testFilesSkipped: testFilesExecuted === null ? null : canonical.size - testFilesExecuted,
    testsExecuted: testsCounts.length > 0 ? Math.round(median(testsCounts)) : null,
    ranRegressionTests,
    costUsd: billedCostUsd(price, billed),
    computeCostUsd: computeCostUsd(price, billed),
    machine: price.machine,
    priceSource: price.source,
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  };
};

export const skippedEntry = (
  lane: LaneId,
  laneLabel: string,
  scenario: string,
  reason: string,
  price: LanePrice,
  testFilesTotal: number,
): HeadToHeadEntry => ({
  id: `${lane}:${scenario}`,
  lane,
  scenario,
  label: laneLabel,
  status: "skipped",
  reason,
  reps: 0,
  wallMs: 0,
  wallMsRuns: [],
  testFilesTotal,
  testFilesExecuted: null,
  testFilesSkipped: null,
  testsExecuted: null,
  ranRegressionTests: null,
  costUsd: 0,
  computeCostUsd: 0,
  machine: price.machine,
  priceSource: price.source,
});
