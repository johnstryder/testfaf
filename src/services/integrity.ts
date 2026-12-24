/**
 * Test-weakening detection (docs/explore/test-weakening.md), first slice. Findings are advisory:
 * nothing here changes `ok`. Every check is a plain count, so the same revisions and runs always
 * give the same notes.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import type {
  DetectedRunner,
  DiffHunk,
  IntegrityNote,
  IntegrityNoteCode,
  RankedFinding,
  TestChangesResponse,
  TrajectoryStep,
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

/**
 * Structured trajectory details for the reviewer report: the red revision/run, the test-only
 * revisions that followed, the files they touched, and the green revision/run.
 */
export const detectTrajectory = (chain: ReadonlyArray<ChainLink>): TrajectoryStep | null => {
  for (let i = 0; i + 1 < chain.length; i++) {
    const cur = chain[i]!;
    const parent = chain[i + 1]!;
    const tests = new Set([...cur.testFiles, ...parent.testFiles]);
    if (cur.changedFiles.length === 0 || !cur.changedFiles.every((f) => isTestSupport(f, tests))) return null;
    const latest = parent.runs[0];
    if (!latest) continue;
    const run = parent.runs.filter((r) => r.runId === latest.runId);
    if (run.some((r) => r.failed > 0)) {
      const slice = chain.slice(0, i + 1).reverse();
      const headGreen = chain[0]!.runs.find((r) => r.ok && !r.filtered);
      const files = [...new Set(slice.flatMap((l) => l.changedFiles))].sort();
      return {
        redRevisionId: parent.revisionId,
        redRunId: latest.runId,
        greenRevisionId: chain[0]!.revisionId,
        ...(headGreen ? { greenRunId: headGreen.runId } : {}),
        testOnlyRevisions: slice.map((l) => l.revisionId),
        files,
      };
    }
    if (run.every((r) => r.ok)) return null;
  }
  return null;
};

/** Past this many LCS cells, the differing middle of a file is emitted as one replace hunk. */
const MAX_LCS_CELLS = 1_000_000;
/** Cap lines per hunk so huge deleted/added files stay readable in PR comments. */
const MAX_HUNK_LINES = 200;

const splitLines = (text: string): Array<string> => {
  if (text === "") return [];
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n");
};

const capLines = (lines: Array<string>): Array<string> =>
  lines.length <= MAX_HUNK_LINES
    ? lines
    : [...lines.slice(0, MAX_HUNK_LINES), `... (${lines.length - MAX_HUNK_LINES} more lines truncated)`];

type EditOp =
  | { readonly op: "eq"; readonly line: string; readonly oldIdx: number; readonly newIdx: number }
  | { readonly op: "del"; readonly line: string; readonly oldIdx: number }
  | { readonly op: "add"; readonly line: string; readonly newIdx: number };

/** Unified diff hunks between `before` and `after` (either may be null for added/deleted files). */
export const diffHunks = (
  file: string,
  before: string | null,
  after: string | null,
  context = 3,
): Array<DiffHunk> => {
  if (before === after) return [];
  if (before === null && after !== null) {
    const b = splitLines(after);
    if (b.length === 0) return [];
    return [
      {
        file,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: b.length,
        lines: capLines(b.map((l) => `+${l}`)),
      },
    ];
  }
  if (before !== null && after === null) {
    const a = splitLines(before);
    if (a.length === 0) return [];
    return [
      {
        file,
        oldStart: 1,
        oldLines: a.length,
        newStart: 0,
        newLines: 0,
        lines: capLines(a.map((l) => `-${l}`)),
      },
    ];
  }
  if (before === null || after === null) return [];

  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return [];

  const ops: Array<EditOp> = [];
  for (let k = 0; k < start; k++) ops.push({ op: "eq", line: a[k]!, oldIdx: k, newIdx: k });

  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0 || n * m > MAX_LCS_CELLS) {
    for (let i = 0; i < n; i++) ops.push({ op: "del", line: a[start + i]!, oldIdx: start + i });
    for (let j = 0; j < m; j++) ops.push({ op: "add", line: b[start + j]!, newIdx: start + j });
  } else {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          a[start + i] === b[start + j]
            ? dp[(i + 1) * w + j + 1]! + 1
            : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        ops.push({ op: "eq", line: a[start + i]!, oldIdx: start + i, newIdx: start + j });
        i++;
        j++;
      } else if (i < n && (j === m || dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!)) {
        ops.push({ op: "del", line: a[start + i]!, oldIdx: start + i });
        i++;
      } else {
        ops.push({ op: "add", line: b[start + j]!, newIdx: start + j });
        j++;
      }
    }
  }

  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ op: "eq", line: a[endA + k]!, oldIdx: endA + k, newIdx: endB + k });
  }

  // Group non-equal ops into unified hunks with `context` surrounding equal lines.
  const changeIndices: Array<number> = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.op !== "eq") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return [];

  const hunks: Array<DiffHunk> = [];
  let gStart = Math.max(0, changeIndices[0]! - context);
  let gEnd = Math.min(ops.length - 1, changeIndices[0]! + context);

  const flush = (lo: number, hi: number) => {
    const slice = ops.slice(lo, hi + 1);
    let oldStart = 0;
    let oldLines = 0;
    let newStart = 0;
    let newLines = 0;
    const lines: Array<string> = [];
    for (const op of slice) {
      if (op.op === "eq") {
        if (oldStart === 0) oldStart = op.oldIdx + 1;
        if (newStart === 0) newStart = op.newIdx + 1;
        oldLines++;
        newLines++;
        lines.push(` ${op.line}`);
      } else if (op.op === "del") {
        if (oldStart === 0) oldStart = op.oldIdx + 1;
        oldLines++;
        lines.push(`-${op.line}`);
      } else {
        if (newStart === 0) newStart = op.newIdx + 1;
        newLines++;
        lines.push(`+${op.line}`);
      }
    }
    hunks.push({ file, oldStart, oldLines, newStart, newLines, lines: capLines(lines) });
  };

  for (let k = 1; k < changeIndices.length; k++) {
    const idx = changeIndices[k]!;
    const nextLo = Math.max(0, idx - context);
    const nextHi = Math.min(ops.length - 1, idx + context);
    if (nextLo <= gEnd + 1) {
      gEnd = nextHi;
    } else {
      flush(gStart, gEnd);
      gStart = nextLo;
      gEnd = nextHi;
    }
  }
  flush(gStart, gEnd);
  return hunks;
};

/**
 * Deterministic priority weights for ranking findings (docs/explore/test-weakening.md §4).
 * Trajectory ("red -> test-only edit -> green") outweighs every other signal; every finding
 * is always listed whatever its score.
 */
const BASE_SCORE: Record<IntegrityNoteCode, number> = {
  red_to_green_test_only: 100,
  test_file_deleted: 40,
  tests_removed: 35,
  test_file_undetected: 30,
  tests_disabled: 30,
  assertions_dropped: 25,
  fewer_ran: 20,
  more_skipped: 20,
  gate_narrowed: 15,
};
const TRAJECTORY_BOOST = 50;

export const rankFindings = (opts: {
  readonly notes: ReadonlyArray<IntegrityNote>;
  readonly trajectoryFiles: ReadonlySet<string>;
  readonly hunksByFile: ReadonlyMap<string, ReadonlyArray<DiffHunk>>;
  readonly justificationByFile?: ReadonlyMap<string, string>;
}): Array<RankedFinding> => {
  const scored = opts.notes.map((note) => {
    const inTrajectory =
      note.code === "red_to_green_test_only" ||
      (note.file !== undefined && opts.trajectoryFiles.has(note.file));
    const score =
      BASE_SCORE[note.code] +
      (note.code !== "red_to_green_test_only" && inTrajectory ? TRAJECTORY_BOOST : 0);

    let hunks: ReadonlyArray<DiffHunk> = [];
    if (note.file !== undefined) {
      hunks = opts.hunksByFile.get(note.file) ?? [];
    } else if (note.code === "red_to_green_test_only") {
      hunks = [...opts.trajectoryFiles]
        .sort()
        .flatMap((f) => opts.hunksByFile.get(f) ?? []);
    }

    const justification = note.file !== undefined ? opts.justificationByFile?.get(note.file) : undefined;

    return {
      rank: 0,
      score,
      code: note.code,
      ...(note.pattern !== undefined ? { pattern: note.pattern } : {}),
      ...(note.file !== undefined ? { file: note.file } : {}),
      ...(note.before !== undefined ? { before: note.before } : {}),
      ...(note.after !== undefined ? { after: note.after } : {}),
      ...(note.redRunId !== undefined ? { redRunId: note.redRunId } : {}),
      inTrajectory,
      ...(justification !== undefined ? { justification } : {}),
      message: note.message,
      hunks: [...hunks],
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.code !== b.code) return a.code.localeCompare(b.code);
    const fa = a.file ?? "";
    const fb = b.file ?? "";
    if (fa !== fb) return fa.localeCompare(fb);
    return a.message.localeCompare(b.message);
  });

  return scored.map((f, idx) => ({ ...f, rank: idx + 1 }));
};

/** Reads two trees and computes unified diff hunks for each given relative path. */
export const collectFileHunks = (
  baseDir: string,
  headDir: string,
  paths: ReadonlyArray<string>,
): Map<string, Array<DiffHunk>> => {
  const map = new Map<string, Array<DiffHunk>>();
  for (const file of [...new Set(paths)].sort()) {
    const hunks = diffHunks(file, read(baseDir, file), read(headDir, file));
    if (hunks.length > 0) map.set(file, hunks);
  }
  return map;
};

/** Whether the caller requested Markdown via `?format=md|markdown` or `Accept: text/markdown`. */
export const wantsMarkdown = (accept: string | undefined, format: string | undefined): boolean => {
  if (format === "md" || format === "markdown") return true;
  if (format === "json") return false;
  if (!accept) return false;
  let mdQ = -1;
  let jsonQ = -1;
  for (const part of accept.split(",")) {
    const [rawType, ...params] = part.trim().split(";");
    const type = rawType?.trim().toLowerCase() ?? "";
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/i);
      if (m) q = Number.parseFloat(m[1]!);
    }
    if (Number.isNaN(q) || q <= 0) continue;
    if (type === "text/markdown" || type === "text/x-markdown") mdQ = Math.max(mdQ, q);
    if (type === "application/json") jsonQ = Math.max(jsonQ, q);
  }
  return mdQ > 0 && mdQ >= jsonQ;
};

const formatHunk = (h: DiffHunk): string => {
  const header = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
  return [`--- a/${h.file}`, `+++ b/${h.file}`, header, ...h.lines].join("\n");
};

/** Formats a reviewer report as Markdown shaped to paste into a PR comment. */
export const formatTestChangesMarkdown = (report: TestChangesResponse): string => {
  const lines: Array<string> = [];
  lines.push(`## Test changes (\`${report.fromRevisionId}\` → \`${report.toRevisionId}\`)`);
  lines.push("");

  if (report.trajectory) {
    const t = report.trajectory;
    lines.push(
      `> **Trajectory:** Run \`${t.redRunId}\` on \`${t.redRevisionId}\` failed, followed by test-only edit(s) (${t.testOnlyRevisions.map((r) => `\`${r}\``).join(", ")}), then tests passed on \`${t.greenRevisionId}\`.`,
    );
    lines.push("");
  }

  if (report.findings.length === 0) {
    lines.push(`No test-weakening findings between \`${report.fromRevisionId}\` and \`${report.toRevisionId}\`.`);
    return lines.join("\n") + "\n";
  }

  lines.push(`**${report.findings.length} finding(s)** ranked by risk (every finding listed).`);
  lines.push("");

  for (const f of report.findings) {
    const patternTag = f.pattern ? ` [${f.pattern}]` : "";
    const fileTag = f.file ? ` — \`${f.file}\`` : "";
    const trajTag = f.inTrajectory && f.code !== "red_to_green_test_only" ? ", in trajectory" : "";
    lines.push(`### ${f.rank}. \`${f.code}\`${patternTag}${fileTag} (score ${f.score}${trajTag})`);
    lines.push("");
    lines.push(f.message);
    if (f.justification) {
      lines.push("");
      lines.push(`**Justification:** ${f.justification}`);
    }
    if (f.hunks.length > 0) {
      lines.push("");
      lines.push("```diff");
      lines.push(f.hunks.map(formatHunk).join("\n"));
      lines.push("```");
    }
    lines.push("");
  }

  if (report.justifications.length > 0) {
    lines.push("### Agent justifications");
    lines.push("");
    for (const j of report.justifications) {
      lines.push(`- \`${j.revisionId}\`: ${j.justification}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
};
