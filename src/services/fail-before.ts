/**
 * Fail-before / pass-after: the pure part. Which changed files are tests, and what a test's
 * result on the build without the fix (before) says about it. Analytics only: nothing here
 * decides `ok`. See docs/explore/fail-before-pass-after.md.
 */
import * as Path from "node:path";
import type { FailBeforeConfidence, RunnerKind, TestCaseResult, TestVerdict } from "../schema.ts";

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
 * Why a test file could not load on before, from the runner's output, or undefined when it
 * does not say.
 */
export const loadErrorOf = (
  file: string,
  stderr: string,
  stdout = "",
  runner: RunnerKind = "bun",
): string | undefined => {
  if (runner === "jest") {
    const lines = Bun.stripANSI(stderr).split("\n");
    const isHeader = (line: string) => /^(?:FAIL|PASS)\s+\S/.test(line.trimStart());
    const start = lines.findIndex((l) => l.trimStart().startsWith(`FAIL ${file}`));
    if (start < 0) return undefined;
    const next = lines.findIndex((l, i) => i > start && isHeader(l));
    const section = lines.slice(start + 1, next < 0 ? undefined : next);
    const title = section.findIndex((l) => l.includes("Test suite failed to run"));
    if (title < 0) return undefined;
    const error = section.slice(title + 1).find((l) => l.trim() !== "" && !/^\s*(?:>?\s*\d+\s*\||at\s)/.test(l));
    return error?.trim() || undefined;
  }

  if (runner === "pytest") {
    const lines = Bun.stripANSI(`${stdout}\n${stderr}`).split("\n");
    const isHeader = (line: string) => /^_+ .* _+$|^=+ .* =+$/.test(line.trim());
    const start = lines.findIndex((l) => l.includes(`ERROR collecting ${file}`));
    if (start < 0) return undefined;
    const next = lines.findIndex((l, i) => i > start && isHeader(l));
    const section = lines.slice(start + 1, next < 0 ? undefined : next);
    const eLine = section.find((l) => /^E\s+\S/.test(l));
    if (eLine) return eLine.replace(/^E\s+/, "").trim();
    return section.find((l) => /(?:ImportError|ModuleNotFoundError|SyntaxError)/.test(l))?.trim() || undefined;
  }

  if (runner === "vitest") {
    const lines = Bun.stripANSI(stderr).split("\n");
    const start = lines.findIndex((l) => l.includes(`FAIL  ${file} [`) || l.trim() === `FAIL  ${file}`);
    if (start < 0) return undefined;
    const error = lines.slice(start + 1).find((l) => l.trim() !== "");
    return error?.trim() || undefined;
  }

  // bun: under the file's own "<file>:" header, bun prints "# Unhandled error between tests",
  // a rule, sometimes the source lines and a caret, then "error: …" or "<ErrorName>: …".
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
  /Cannot find module|Cannot find package|not found in module|is not exported|does not provide an export|is not a function|is not defined|is not a constructor|ModuleNotFoundError|ImportError|module ['"][^'"]+['"] has no attribute/i;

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
