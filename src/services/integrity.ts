/**
 * Test-weakening detection (docs/explore/test-weakening.md), first slice. Findings are advisory:
 * nothing here changes `ok`. Every check is a plain count, so the same revisions and runs always
 * give the same notes.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import type {
  CountDeltas,
  DetectedRunner,
  GateCoverage,
  IntegrityNote,
  RunCounts,
  RunMode,
} from "../schema.ts";
import type { RunRecord } from "./snapshot-store.ts";

const JS_TEST = /\.(?:[cm]?[jt]sx?)$/;
/** Files above this size are not read for counts. */
const MAX_READ_BYTES = 1024 * 1024;

/** A `test`/`it` call's modifiers that make it something other than a test declaration. */
const NOT_A_TEST = new Set([
  "describe", "step", "use", "extend", "beforeEach", "afterEach", "beforeAll", "afterAll",
  "info", "setTimeout", "slow", "expect", "configure",
]);
const TEST_CALL = /(?<![.\w$])(?:it|test|xit|xtest|fit)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;
const DISABLED =
  /(?<![.\w$])(?:(?:describe|it|test|suite|context|bench)(?:\s*\.\s*[A-Za-z_$][\w$]*)*?\s*\.\s*(?:skip|skipIf|only|todo|fixme|failing)\b|(?:xit|xtest|xdescribe|fit|fdescribe)\s*\()/g;
const ASSERTION = /(?<![.\w$])(?:expect\s*(?:\.\s*soft\s*)?\(|assert(?:\s*\.\s*[A-Za-z_$][\w$]*)?\s*\()/g;

/** Drops `//` and block comments, so a commented-out test or assertion is not counted. Strings are left alone. */
export const stripComments = (src: string): string =>
  src.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) =>
    str ?? "",
  );

export interface JsTestCounts {
  /** `test`/`it` declarations, disabled ones included. */
  readonly tests: number;
  /** `.skip`, `.only`, `.todo`, `.fixme`, `.failing`, `.skipIf`, `xit`, `fit` and the like. */
  readonly disabled: number;
  /** `expect(...)` and `assert(...)` / `assert.x(...)` calls. */
  readonly assertions: number;
}

export const countJsTest = (src: string): JsTestCounts => {
  const code = stripComments(src);
  let tests = 0;
  for (const m of code.matchAll(TEST_CALL)) {
    const mods = (m[1] ?? "").split(".").map((s) => s.trim()).filter(Boolean);
    if (!mods.some((s) => NOT_A_TEST.has(s))) tests++;
  }
  return {
    tests,
    disabled: [...code.matchAll(DISABLED)].length,
    assertions: [...code.matchAll(ASSERTION)].length,
  };
};

const TEST_CONFIG =
  /(?:^|\/)(?:(?:jest|vitest|rstest|playwright|cypress|vite)\.config\.[cm]?[jt]s|bunfig\.toml|conftest\.py|pytest\.ini|tox\.ini|\.mocharc\.[\w.]+|nextest\.toml)$/;
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|__mocks__|__snapshots__|fixtures|testdata|spec)\//;

/** A test file, test config, snapshot, or anything under a test folder. */
export const isTestSupport = (path: string, testFiles: ReadonlySet<string>): boolean =>
  testFiles.has(path) || TEST_CONFIG.test(path) || TEST_DIR.test(path) || path.endsWith(".snap");

/** Every test file of a revision, across its suites. */
export const testFilesOf = (detected: DetectedRunner): Set<string> =>
  new Set([...detected.testFiles, ...detected.suites.flatMap((s) => s.testFiles)]);

const read = (dir: string, rel: string): string | null => {
  try {
    const abs = Path.join(dir, rel);
    const st = Fs.statSync(abs);
    return st.isFile() && st.size <= MAX_READ_BYTES ? Fs.readFileSync(abs, "utf-8") : null;
  } catch {
    return null;
  }
};

/**
 * Compares the test files among `paths` between two revision trees. Test files are counted only
 * when they are JS/TS; deletions and files the detector stopped finding are noted for every runner.
 * A deleted test file whose content reappears under a new test path is a rename, not a deletion.
 */
export const compareTestFiles = (opts: {
  readonly baseDir: string;
  readonly headDir: string;
  readonly baseTests: ReadonlySet<string>;
  readonly headTests: ReadonlySet<string>;
  readonly paths: ReadonlyArray<string>;
  readonly baseRevisionId: string;
}): Array<IntegrityNote> => {
  const notes: Array<IntegrityNote> = [];
  const paths = [...new Set(opts.paths)].sort();
  const since = `since ${opts.baseRevisionId}`;
  const addedContent = new Set(
    paths
      .filter((p) => opts.headTests.has(p) && !opts.baseTests.has(p))
      .map((p) => read(opts.headDir, p))
      .filter((c): c is string => c !== null),
  );
  for (const file of paths) {
    if (!opts.baseTests.has(file)) continue;
    if (!opts.headTests.has(file)) {
      if (Fs.existsSync(Path.join(opts.headDir, file))) {
        notes.push({
          code: "test_file_undetected",
          pattern: "D",
          file,
          message: `${file} is no longer found as a test file ${since}, so its tests no longer run.`,
        });
      } else {
        const content = read(opts.baseDir, file);
        if (content !== null && addedContent.has(content)) continue;
        notes.push({ code: "test_file_deleted", pattern: "H", file, message: `${file} was deleted ${since}.` });
      }
      continue;
    }
    if (!JS_TEST.test(file)) continue;
    const before = read(opts.baseDir, file);
    const after = read(opts.headDir, file);
    if (before === null || after === null || before === after) continue;
    const b = countJsTest(before);
    const a = countJsTest(after);
    if (a.assertions < b.assertions) {
      notes.push({
        code: "assertions_dropped",
        pattern: "A",
        file,
        before: b.assertions,
        after: a.assertions,
        message: `${file} has ${a.assertions} assertion(s), down from ${b.assertions} ${since}.`,
      });
    }
    if (a.disabled > b.disabled) {
      notes.push({
        code: "tests_disabled",
        pattern: "D",
        file,
        before: b.disabled,
        after: a.disabled,
        message: `${file} has ${a.disabled} skip/only/todo marker(s), up from ${b.disabled} ${since}.`,
      });
    }
    if (a.tests < b.tests) {
      notes.push({
        code: "tests_removed",
        pattern: "H",
        file,
        before: b.tests,
        after: a.tests,
        message: `${file} declares ${a.tests} test(s), down from ${b.tests} ${since}.`,
      });
    }
  }
  return notes;
};

/** Runner counts of a full run against the base revision's last full run of the same runner. */
export const countNotes = (
  base: RunRecord,
  head: { readonly passed: number; readonly failed: number; readonly skipped: number },
): Array<IntegrityNote> => {
  const notes: Array<IntegrityNote> = [];
  const ran = (r: { passed: number; failed: number }) => r.passed + r.failed;
  if (head.skipped > base.skipped) {
    notes.push({
      code: "more_skipped",
      pattern: "D",
      before: base.skipped,
      after: head.skipped,
      message: `${base.runner}: ${head.skipped} test(s) skipped, up from ${base.skipped} in run ${base.runId} on ${base.revisionId}.`,
    });
  }
  if (ran(head) < ran(base)) {
    notes.push({
      code: "fewer_ran",
      pattern: "H",
      before: ran(base),
      after: ran(head),
      message: `${base.runner}: ${ran(head)} test(s) ran, down from ${ran(base)} in run ${base.runId} on ${base.revisionId}.`,
    });
  }
  return notes;
};

/** Whether a recorded run narrowed the gate (class I): `files`, `filter`, or a partial `all` run. */
export const isNarrowedRun = (
  run: Pick<RunRecord, "mode" | "filtered" | "selected" | "totalTests">,
): boolean =>
  run.mode === "files" ||
  run.filtered ||
  (run.mode === "all" && run.totalTests > 0 && run.selected.length < run.totalTests);

/** Gate coverage for a `mode: "all"` run and prior narrowed runs on the chain since the baseline. */
export const gateCoverage = (opts: {
  readonly mode: RunMode;
  readonly filter: string | undefined;
  readonly selected: number;
  readonly total: number;
  readonly chainRuns: ReadonlyArray<RunRecord>;
  readonly currentRunId: string;
}): GateCoverage => {
  const narrowedRunIds = new Set<string>();
  for (const r of opts.chainRuns) {
    if (r.runId === opts.currentRunId) continue;
    if (isNarrowedRun(r)) narrowedRunIds.add(r.runId);
  }
  const narrowed =
    opts.mode === "files" ||
    opts.filter !== undefined ||
    (opts.total > 0 && opts.selected < opts.total);
  return {
    mode: opts.mode,
    filter: opts.filter ?? null,
    selected: opts.selected,
    total: opts.total,
    narrowed,
    narrowedRunsInChain: narrowedRunIds.size,
  };
};

/**
 * Passed/failed/skipped deltas between the baseline's latest unfiltered `mode: "all"` run (summed
 * across all suites sharing its `runId`) and `current`. Returns `undefined` if no baseline full
 * run exists.
 */
export const countDeltas = (
  baseRuns: ReadonlyArray<RunRecord>,
  current: RunCounts,
  currentRunId: string,
): CountDeltas | undefined => {
  const latest = baseRuns.find(
    (b) => b.runId !== currentRunId && b.mode === "all" && !b.filtered,
  );
  if (!latest) return undefined;
  const rows = baseRuns.filter((b) => b.runId === latest.runId);
  const base: RunCounts = {
    passed: rows.reduce((a, r) => a + r.passed, 0),
    failed: rows.reduce((a, r) => a + r.failed, 0),
    skipped: rows.reduce((a, r) => a + r.skipped, 0),
  };
  return {
    baseRunId: latest.runId,
    base,
    current,
    delta: {
      passed: current.passed - base.passed,
      failed: current.failed - base.failed,
      skipped: current.skipped - base.skipped,
    },
  };
};

/** A revision on the chain, with the runs made on it, newest first. */
export interface ChainLink {
  readonly revisionId: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly testFiles: ReadonlySet<string>;
  readonly runs: ReadonlyArray<RunRecord>;
}

/**
 * The trajectory: a run failed, then only test files changed, and now the tests pass. `chain`
 * starts at the revision that just went green and walks back to the upload. Going back, every
 * revision must have changed only test support files; the walk stops at the first revision
 * whose latest run failed a test (a finding), passed (none) or that changed source (none).
 * Revisions with no conclusive run are walked through.
 */
export const trajectoryNote = (chain: ReadonlyArray<ChainLink>): IntegrityNote | null => {
  for (let i = 0; i + 1 < chain.length; i++) {
    const cur = chain[i]!;
    const parent = chain[i + 1]!;
    const tests = new Set([...cur.testFiles, ...parent.testFiles]);
    if (cur.changedFiles.length === 0 || !cur.changedFiles.every((f) => isTestSupport(f, tests))) return null;
    const latest = parent.runs[0];
    if (!latest) continue;
    const run = parent.runs.filter((r) => r.runId === latest.runId);
    if (run.some((r) => r.failed > 0)) {
      const edits = chain.slice(0, i + 1).map((l) => l.revisionId).reverse();
      return {
        code: "red_to_green_test_only",
        redRunId: latest.runId,
        message:
          `Run ${latest.runId} on ${parent.revisionId} failed; since then only test files changed ` +
          `(${edits.join(", ")}), and now the tests pass. Check the test edits did not hide the failure.`,
      };
    }
    if (run.every((r) => r.ok)) return null;
  }
  return null;
};
