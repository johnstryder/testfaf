/**
 * Fail-before / pass-after: the pure part. Which changed files are tests, and what a test's
 * result on the build without the fix (before) says about it. Analytics only: nothing here
 * decides `ok`. See docs/explore/fail-before-pass-after.md.
 */
import * as Path from "node:path";
import type { FailBeforeConfidence, TestCaseResult, TestVerdict } from "../schema.ts";
import { toHunks, type Token, tokenize } from "./mutate.ts";

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "__mocks__", "fixtures", "__fixtures__", "testdata"]);
const HELPER = /(?:^|[-_.])(?:test|spec)[-_]?(?:utils?|helpers?|setup|support)\.[^/]+$|^setupTests\.[^/]+$|^conftest\.py$/i;

/** Snapshot files are never copied onto before: it keeps its own, so they prove nothing. */
export const isSnapshot = (path: string): boolean =>
  path.endsWith(".snap") || path.split("/").includes("__snapshots__");

/** A test file, or a file only tests use: fixtures, conftest, testdata and helpers. */
const isTestSide = (path: string, testFiles: ReadonlySet<string>): boolean =>
  testFiles.has(path) || HELPER.test(Path.posix.basename(path)) || path.split("/").slice(0, -1).some((d) => TEST_DIRS.has(d));

/** Splits the changed files into the tests side (copied onto before), the source side and snapshots. */
export const splitDelta = (
  delta: ReadonlyArray<string>,
  testFiles: ReadonlyArray<string>,
): { testDelta: Array<string>; srcDelta: Array<string>; snapshots: Array<string> } => {
  const tests = new Set(testFiles);
  const sorted = [...new Set(delta)].sort();
  const snapshots = sorted.filter(isSnapshot);
  const rest = sorted.filter((p) => !isSnapshot(p));
  return {
    testDelta: rest.filter((p) => isTestSide(p, tests)),
    srcDelta: rest.filter((p) => !isTestSide(p, tests)),
    snapshots,
  };
};

export interface Verdict {
  readonly verdict: TestVerdict;
  readonly confidence: FailBeforeConfidence;
  readonly reason: string;
}

const firstLine = (text: string | undefined) => (text ?? "").split("\n")[0]!.trim();

/** bun 1.5 and later report a file that did not load as one failed test case with this name. */
export const UNHANDLED_ERROR = "(unhandled error)";

/**
 * Why bun could not load a test file, from its stderr, or undefined when it does not say.
 * Under the file's own "<file>:" header, bun prints "# Unhandled error between tests", a rule,
 * sometimes the source lines and a caret, then "error: …" or "<ErrorName>: …".
 */
export const loadErrorOf = (file: string, stderr: string): string | undefined => {
  // Under GITHUB_ACTIONS the header is "::group::<file>:".
  const lines = Bun.stripANSI(stderr).replace(/^::group::/gm, "").split("\n");
  const isHeader = (line: string) => /^\S.*\.[cm]?[jt]sx?:$/.test(line);
  const start = lines.indexOf(`${file}:`);
  // bun stopped before it reached any file, as when a preload is missing.
  if (!lines.some(isHeader)) return lines.find((l) => l.startsWith("error: "))?.slice("error: ".length);
  if (start < 0) return undefined;
  const next = lines.findIndex((l, i) => i > start && isHeader(l));
  const section = lines.slice(start + 1, next < 0 ? undefined : next);
  const title = section.indexOf("# Unhandled error between tests");
  if (title < 0) return undefined;
  const error = section.slice(title + 2).find((l) => !/^\s*(\d+ \|.*|\^)?$/.test(l));
  return error?.replace(/^error: /, "").trim() || undefined;
};

/** The test cannot have run its assertions: the code it calls is not there yet. */
const MISSING_SYMBOL =
  /Cannot find module|Cannot find package|not found in module|is not exported|does not provide an export|is not a function|is not defined|is not a constructor|ModuleNotFoundError|ImportError/i;

/**
 * Judges one test from its result after the change and on before (signals 1 and 3 of the
 * doc: the kind of failure, and whether the test's imports reach the changed source).
 * `before` is null when the test did not run there; `loadError` then says why, if known.
 * `rerun` is the second try of a test that failed on before. `reaches` lists the changed
 * source files in the test's import closure, or is null when imports are not traced.
 */
export const classifyTest = (input: {
  readonly after: TestCaseResult;
  readonly before: TestCaseResult | null;
  readonly loadError?: string;
  readonly rerun: TestCaseResult | null;
  readonly reaches: ReadonlyArray<string> | null;
}): Verdict => {
  const { after, before, rerun, reaches } = input;
  if (after.status === "failed") return { verdict: "fails_after", confidence: "high", reason: "Fails after the change" };
  if (!before) {
    return {
      verdict: "errors_on_before",
      confidence: "high",
      reason: input.loadError ? `Did not load on before: ${firstLine(input.loadError)}` : "Did not run on before",
    };
  }
  if (before.status === "skipped") return { verdict: "errors_on_before", confidence: "medium", reason: "Skipped on before" };
  if (before.status === "passed") {
    return { verdict: "passes_on_both", confidence: "high", reason: "Passes on before too, so it does not catch the change" };
  }
  if (rerun?.status === "passed") {
    return { verdict: "flaky_on_before", confidence: "high", reason: "Failed on before, then passed when rerun" };
  }

  const kind = before.kind ?? "";
  const message = before.message ?? "";
  const what = `${kind ? `${kind}: ` : ""}${firstLine(message)}`;
  if (/snapshot/i.test(message)) {
    return { verdict: "errors_on_before", confidence: "high", reason: `Only a snapshot failed on before: ${what}` };
  }
  if (kind === "SyntaxError" || MISSING_SYMBOL.test(message)) {
    return { verdict: "errors_on_before", confidence: "high", reason: `Code the test needs is missing on before: ${what}` };
  }
  if (/assert/i.test(kind) || /^expect\(/.test(message) || /^assert/i.test(message)) {
    if (reaches && reaches.length > 0) {
      return {
        verdict: "fails_correctly",
        confidence: "medium",
        reason: `An assertion fails on before, and the test imports changed source (${reaches.join(", ")})`,
      };
    }
    return {
      verdict: "fails_correctly",
      confidence: "low",
      reason:
        reaches === null
          ? "An assertion fails on before; imports are not traced for this runner"
          : "An assertion fails on before, but no changed source file was found among the test's imports",
    };
  }
  if (/timeout|timed out/i.test(`${kind} ${message}`)) {
    return { verdict: "fails_wrong_reason", confidence: "medium", reason: `Timed out on before: ${what}` };
  }
  return { verdict: "fails_wrong_reason", confidence: "medium", reason: `Fails on before, but not on an assertion: ${what}` };
};

// ---------------------------------------------------------------------------------------------
// Diff-hunk scoping for unchanged tests in changed files
// ---------------------------------------------------------------------------------------------

const JS_TEST = /\.(?:[cm]?[jt]sx?)$/;
const MAX_LCS_CELLS = 4_000_000;

export interface DiffHunks {
  /** Inclusive 1-based `[startLine, endLine]` ranges of added or modified lines in `after`. */
  readonly hunks: ReadonlyArray<readonly [number, number]>;
  /**
   * 1-based line numbers in `after` immediately before a deletion (0 means before line 1).
   * A deletion at `d` touches a test range `[start, end]` only when strictly inside (`start <= d && d < end`).
   */
  readonly deletions: ReadonlyArray<number>;
}

/** Added/modified line hunks and pure deletion points in `after` relative to `before`. */
export const diffHunks = (before: string | null, after: string): DiffHunks => {
  const b = after.split("\n");
  if (before === null) return { hunks: b.length > 0 ? [[1, b.length]] : [], deletions: [] };
  if (before === after) return { hunks: [], deletions: [] };
  const a = before.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (m === 0) return { hunks: [], deletions: n > 0 ? [start] : [] };
  if (n === 0 || n * m > MAX_LCS_CELLS) return { hunks: [[start + 1, endB]], deletions: [] };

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
  const changed: Array<number> = [];
  const deletions: Array<number> = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      i++;
      j++;
    } else if (i < n && (j === m || dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!)) {
      const pos = start + j;
      if (deletions[deletions.length - 1] !== pos) deletions.push(pos);
      i++;
    } else {
      changed.push(start + j + 1);
      j++;
    }
  }
  return { hunks: toHunks(changed), deletions };
};

export const rangeOverlapsDiff = (range: readonly [number, number], diff: DiffHunks): boolean => {
  const [start, end] = range;
  for (const [hStart, hEnd] of diff.hunks) {
    if (start <= hEnd && hStart <= end) return true;
  }
  for (const d of diff.deletions) {
    if (start <= d && d < end) return true;
  }
  return false;
};

export interface TestRange {
  /** Static full test name (`describe > ... > test`) when all string literals are static, else null. */
  readonly name: string | null;
  readonly startLine: number;
  readonly endLine: number;
}

const TEST_CALLEES = new Set(["test", "it", "fit", "xit", "xtest"]);
const DESCRIBE_CALLEES = new Set(["describe", "fdescribe", "xdescribe", "suite", "context"]);
const NOT_A_TEST = new Set([
  "describe", "step", "use", "extend", "beforeEach", "afterEach", "beforeAll", "afterAll",
  "info", "setTimeout", "slow", "expect", "configure",
]);
const CURRIED_MODS = new Set(["each", "for", "if", "skipIf"]);
const DECL_KEYWORDS = new Set(["function", "const", "let", "var", "class"]);

const matchClose = (tokens: ReadonlyArray<Token>, open: number): number => {
  const openText = tokens[open]?.text;
  const want = openText === "(" ? ")" : openText === "{" ? "}" : "]";
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct") {
      if (t.text === openText) depth++;
      else if (t.text === want && --depth === 0) return i;
    }
  }
  return -1;
};

const skipTemplate = (tokens: ReadonlyArray<Token>, start: number): number => {
  let j = start;
  let depth = 0;
  while (j < tokens.length) {
    const t = tokens[j]!;
    if (t.kind === "template") {
      if (t.text.startsWith("`") && t.text.endsWith("${")) depth++;
      else if (t.text.startsWith("}") && t.text.endsWith("`")) depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return j;
};

const unquote = (tok: Token | undefined): string | null => {
  if (!tok) return null;
  if (tok.kind === "string" && tok.text.length >= 2) {
    return tok.text
      .slice(1, -1)
      .replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c));
  }
  if (tok.kind === "template" && tok.text.startsWith("`") && tok.text.endsWith("`")) {
    return tok.text.slice(1, -1).replace(/\\(.)/g, (_, c: string) => c);
  }
  return null;
};

/** Light parse of JS/TS test declarations (`test`/`it` and enclosing `describe`s) to 1-based line ranges. */
export const parseJsTestRanges = (src: string): Array<TestRange> => {
  const tokens = tokenize(src);
  const ranges: Array<TestRange> = [];
  const describes: Array<{ readonly name: string | null; readonly endIdx: number }> = [];

  for (let i = 0; i < tokens.length; i++) {
    while (describes.length > 0 && describes[describes.length - 1]!.endIdx < i) describes.pop();
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;
    const isTestCallee = TEST_CALLEES.has(tok.text);
    const isDescribeCallee = DESCRIBE_CALLEES.has(tok.text);
    if (!isTestCallee && !isDescribeCallee) continue;

    const prev = tokens[i - 1];
    if (prev?.kind === "punct" && (prev.text === "." || prev.text === "?.")) continue;
    if (prev?.kind === "ident" && DECL_KEYWORDS.has(prev.text)) continue;

    let j = i + 1;
    const mods: Array<string> = [];
    let broken = false;
    while (
      j + 1 < tokens.length &&
      tokens[j]!.kind === "punct" &&
      tokens[j]!.text === "." &&
      tokens[j + 1]!.kind === "ident"
    ) {
      const mod = tokens[j + 1]!.text;
      mods.push(mod);
      j += 2;
      if (CURRIED_MODS.has(mod)) {
        if (tokens[j]?.kind === "punct" && tokens[j]!.text === "(") {
          const close = matchClose(tokens, j);
          if (close < 0) {
            broken = true;
            break;
          }
          j = close + 1;
        } else if (tokens[j]?.kind === "template") {
          j = skipTemplate(tokens, j);
        }
      }
    }
    if (broken || tokens[j]?.kind !== "punct" || tokens[j]!.text !== "(") continue;
    const close = matchClose(tokens, j);
    if (close < 0) continue;
    // Skip method definitions like `{ test() { ... } }`.
    if (tokens[close + 1]?.kind === "punct" && tokens[close + 1]!.text === "{") continue;

    const label = unquote(tokens[j + 1]);
    if (isDescribeCallee || mods.includes("describe")) {
      describes.push({ name: label, endIdx: close });
      i = j;
      continue;
    }
    if (isTestCallee && !mods.some((m) => NOT_A_TEST.has(m))) {
      const fullName =
        label !== null && describes.every((d) => d.name !== null)
          ? [...describes.map((d) => d.name!), label].join(" > ")
          : null;
      ranges.push({ name: fullName, startLine: tok.line, endLine: tokens[close]!.line });
      i = close;
    }
  }
  return ranges;
};

/** Maps a reported test case to its 1-based `[startLine, endLine]` range, or null when unknown. */
export const findTestRange = (
  test: TestCaseResult,
  ranges: ReadonlyArray<TestRange>,
): readonly [number, number] | null => {
  if (test.line !== undefined) {
    const atStart = ranges.filter((r) => r.startLine === test.line);
    if (atStart.length === 1) return [atStart[0]!.startLine, atStart[0]!.endLine];
    if (atStart.length > 1) {
      const exact = atStart.find((r) => r.name === test.name);
      if (exact) return [exact.startLine, exact.endLine];
      return [atStart[0]!.startLine, Math.max(...atStart.map((r) => r.endLine))];
    }
    const containing = ranges.filter((r) => r.startLine <= test.line! && test.line! <= r.endLine);
    if (containing.length > 0) {
      const exact = containing.find((r) => r.name === test.name);
      if (exact) return [exact.startLine, exact.endLine];
      containing.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
      return [containing[0]!.startLine, containing[0]!.endLine];
    }
  }
  const byName = ranges.find((r) => r.name === test.name);
  return byName ? [byName.startLine, byName.endLine] : null;
};

/**
 * Keeps only tests in a changed file whose body overlaps the diff hunks between `before` and
 * `after`. In a brand-new file (`before === null`), every test is kept. When a test's line range
 * cannot be mapped (e.g. a non-JS file or dynamic wrapper), it is kept rather than dropped.
 */
export const filterTouchedTests = (input: {
  readonly file: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly tests: ReadonlyArray<TestCaseResult>;
}): Array<TestCaseResult> => {
  const { file, before, after, tests } = input;
  if (tests.length === 0 || before === null || after === null) return [...tests];
  const diff = diffHunks(before, after);
  if (diff.hunks.length === 0 && diff.deletions.length === 0) return [];
  if (!JS_TEST.test(file)) return [...tests];
  const ranges = parseJsTestRanges(after);
  return tests.filter((t) => {
    const range = findTestRange(t, ranges);
    return range === null || rangeOverlapsDiff(range, diff);
  });
};
