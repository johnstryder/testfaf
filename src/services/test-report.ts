/**
 * Per-test results from a runner's JUnit or JSON report. Shard counts come from `parseOutput`;
 * this adds what each test did, which fail-before needs to judge single tests.
 */
import * as Path from "node:path";
import type { RunnerKind, ShardResult, TestCaseResult } from "../schema.ts";

/** Failure messages are cut to this many characters. */
const MAX_MESSAGE = 300;

/** Sentinel line printed before a Jest JSON report on stdout. */
export const JEST_JSON_MARKER = "__TESTFAF_JEST_JSON__";

/** Runners whose shard command asks for a JUnit or JSON report on stdout. */
export const REPORTS_TESTS: ReadonlySet<RunnerKind> = new Set<RunnerKind>(["bun", "vitest", "jest", "pytest", "rstest", "maestro"]);

/** Runners fail-before judges. */
export const FAIL_BEFORE_RUNNERS: ReadonlySet<RunnerKind> = new Set<RunnerKind>(["bun", "vitest", "jest", "pytest"]);

/** Most failing test ids listed on a suite or run; the shards keep every test. */
export const MAX_FAILED_TESTS = 200;

/**
 * Ids of the failed tests across `shards`, in shard order, or undefined when that list would
 * be incomplete: a shard that is not ok has no test cases (no report, a timeout, or a runner
 * that does not report them). Cached shards are passes, so they never add to it.
 */
export const failedTestsOf = (shards: ReadonlyArray<ShardResult>): Array<string> | undefined => {
  const ids = new Set<string>();
  for (const shard of shards) {
    if (!shard.tests) {
      if (!shard.ok || shard.failed > 0) return undefined;
      continue;
    }
    for (const t of shard.tests) if (t.status === "failed") ids.add(t.id);
  }
  return [...ids].slice(0, MAX_FAILED_TESTS);
};

/** pytest reports no failure `type`; its message starts with the exception, e.g. `ValueError: …`. */
const kindFromMessage = (message: string | undefined): string | undefined =>
  message?.match(/^((?:[A-Za-z_][\w.]*)?(?:Error|Exception|Exit|Interrupt|Failed)):/)?.[1];

const decode = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[e.toLowerCase()]!;
  });

const attrs = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = decode(m[2] ?? m[3] ?? "");
  return out;
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** First stack frame referencing `file`, returning `[full, line, trailingErrorKind?]`. */
const frameInFile = (text: string, file: string): RegExpMatchArray | null =>
  text
    .replace(/\\/g, "/")
    .match(
      new RegExp(
        `(?:^|[\\s(\\/])${escapeRegExp(file)}:(\\d+)(?::\\s*((?:[A-Za-z_][\\w.]*)?(?:Error|Exception|Exit|Interrupt|Failed)))?`,
      ),
    );

/**
 * The report at the end of `stdout`, and what came before it. A report cut off by the
 * output limit is not one: it stays in `rest`.
 */
export const extractJunit = (stdout: string): { xml: string | null; rest: string } => {
  const start = stdout.lastIndexOf("<?xml");
  if (start < 0) return { xml: null, rest: stdout };
  const xml = stdout.slice(start).trimEnd();
  if (!/^<\?xml[^>]*\?>\s*<testsuites\b/.test(xml) || !xml.endsWith("</testsuites>")) return { xml: null, rest: stdout };
  return { xml, rest: stdout.slice(0, start) };
};

/**
 * Every test case in a JUnit report, in order. A test's id is `file::describe > … > name`.
 * A file that failed to load has no test cases, or from bun 1.5 one named "(unhandled error)". Null when it is not a JUnit report.
 */
export const parseJunit = (
  xml: string,
  options: {
    /** pytest writes 0-based `line` attributes; everyone else 1-based. */
    readonly zeroBasedLines?: boolean;
  } = {},
): Array<TestCaseResult> | null => {
  if (!/<testsuites\b/.test(xml)) return null;
  const tests: Array<TestCaseResult> = [];
  /** Names of the open `<testsuite>` elements: the file, then each describe block. */
  const suites: Array<string> = [];
  let current: { open: Record<string, string>; status: TestCaseResult["status"]; failure?: { attrs: Record<string, string>; body: string } } | null = null;

  const finish = () => {
    if (!current) return;
    const file = current.open.file ?? suites[0] ?? "";
    // pytest (xunit1) names the class only in `classname`: `tests.test_x.TestGroup` for
    // `tests/test_x.py`. Keep it, so two classes' `test_a` stay two tests.
    const module = file.endsWith(".py") ? file.slice(0, -3).replace(/\//g, ".") : null;
    const classname = current.open.classname;
    const cls =
      module && classname?.startsWith(`${module}.`) ? classname.slice(module.length + 1).split(".") : [];
    const name = [...suites.slice(1), ...cls, current.open.name ?? ""].join(" > ");
    const failure = current.failure;
    const message = failure ? (failure.attrs.message ?? decode(failure.body)).trim() || undefined : undefined;
    // The failing frame in the test file says more than the line the test starts on.
    const frame = failure && file ? frameInFile(decode(failure.body), file) : null;
    const startLine =
      current.open.line !== undefined && options.zeroBasedLines ? String(Number(current.open.line) + 1) : current.open.line;
    const line = frame?.[1] ?? startLine;
    const kind = failure?.attrs.type ?? kindFromMessage(message) ?? frame?.[2];
    tests.push({
      id: `${file}::${name}`,
      file,
      name,
      status: current.status,
      ...(kind ? { kind } : {}),
      ...(message !== undefined ? { message: message.slice(0, MAX_MESSAGE) } : {}),
      ...(line !== undefined && Number.isFinite(Number(line)) ? { line: Number(line) } : {}),
    });
    current = null;
  };

  const tag = /<(\/?)(testsuites|testsuite|testcase|failure|error|skipped)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    const [, closing, name, raw, selfClosing] = m as unknown as [string, string, string, string, string];
    if (name === "testsuite") {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attrs(raw).name ?? "");
    } else if (name === "testcase") {
      if (closing) finish();
      else {
        current = { open: attrs(raw), status: "passed" };
        if (selfClosing) finish();
      }
    } else if (current && !closing && (name === "failure" || name === "error")) {
      let body = "";
      if (!selfClosing) {
        const end = xml.indexOf(`</${name}>`, tag.lastIndex);
        body = xml.slice(tag.lastIndex, end < 0 ? undefined : end);
        if (end >= 0) tag.lastIndex = end + name.length + 3;
      }
      current.status = "failed";
      current.failure ??= { attrs: attrs(raw), body };
    } else if (current && !closing && name === "skipped" && current.status !== "failed") {
      current.status = "skipped";
    }
  }
  return tests;
};

/**
 * The Jest JSON report at the end of `stdout`, and what came before it. A report cut off by
 * the output limit is left alone in `rest`.
 */
export const extractJestJson = (stdout: string): { json: string | null; rest: string } => {
  const needle = `\n${JEST_JSON_MARKER}\n`;
  const start = stdout.lastIndexOf(needle);
  if (start >= 0) {
    const json = stdout.slice(start + needle.length).trim();
    if (!json.startsWith("{") || !json.endsWith("}")) return { json: null, rest: stdout };
    return { json, rest: stdout.slice(0, start) };
  }
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return { json: trimmed, rest: "" };
  return { json: null, rest: stdout };
};

interface JestAssertionResult {
  readonly ancestorTitles?: ReadonlyArray<string>;
  readonly title?: string;
  readonly status?: string;
  readonly location?: { readonly line?: number } | null;
  readonly failureMessages?: ReadonlyArray<string>;
}

interface JestSuiteResult {
  readonly name?: string;
  readonly assertionResults?: ReadonlyArray<JestAssertionResult>;
}

const resolveJestFile = (
  rawName: string,
  shardFiles: ReadonlyArray<string> | undefined,
  rootDir: string | undefined,
): string => {
  const norm = rawName.replace(/\\/g, "/");
  if (shardFiles && shardFiles.length > 0) {
    const sorted = [...shardFiles].sort((a, b) => b.length - a.length);
    for (const f of sorted) {
      if (norm === f || norm.endsWith(`/${f}`)) return f;
    }
  }
  if (rootDir) {
    const rel = Path.relative(rootDir, rawName).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..")) return rel;
  }
  return norm;
};

/** Every test case in a Jest `--json --outputFile` report, in order. Null when not a Jest report. */
export const parseJestJson = (
  raw: string,
  options: { readonly shardFiles?: ReadonlyArray<string>; readonly rootDir?: string } = {},
): Array<TestCaseResult> | null => {
  let parsed: { testResults?: ReadonlyArray<JestSuiteResult> };
  try {
    parsed = JSON.parse(raw) as { testResults?: ReadonlyArray<JestSuiteResult> };
  } catch {
    return null;
  }
  if (!parsed || !Array.isArray(parsed.testResults)) return null;

  const tests: Array<TestCaseResult> = [];
  for (const suite of parsed.testResults) {
    const file = resolveJestFile(suite.name ?? "", options.shardFiles, options.rootDir);
    for (const ar of suite.assertionResults ?? []) {
      const ancestors = Array.isArray(ar.ancestorTitles) ? ar.ancestorTitles : [];
      const title = typeof ar.title === "string" ? ar.title : "";
      const name = [...ancestors, title].join(" > ");
      const status: TestCaseResult["status"] =
        ar.status === "passed" ? "passed" : ar.status === "failed" ? "failed" : "skipped";

      let kind: string | undefined;
      let message: string | undefined;
      let line: number | undefined = typeof ar.location?.line === "number" ? ar.location.line : undefined;

      if (status === "failed" && Array.isArray(ar.failureMessages) && ar.failureMessages.length > 0) {
        const clean = Bun.stripANSI(ar.failureMessages[0] ?? "");
        const frame = file ? frameInFile(clean, file) : null;
        if (frame?.[1] !== undefined && Number.isFinite(Number(frame[1]))) line = Number(frame[1]);

        const body = clean.split(/\n[ \t]+at /)[0]!.trim();
        const errMatch = body.match(/^((?:[A-Za-z_][\w.]*)?(?:Error|Exception)):[ \t]*([\s\S]*)$/);
        if (errMatch) {
          const rawKind = errMatch[1]!;
          const rest = errMatch[2]!.trim();
          message = rest || body;
          kind = rawKind === "Error" && /^expect\(/.test(message) ? "AssertionError" : rawKind;
        } else {
          message = body || undefined;
          if (message && /^expect\(/.test(message)) kind = "AssertionError";
        }
      }

      tests.push({
        id: `${file}::${name}`,
        file,
        name,
        status,
        ...(kind ? { kind } : {}),
        ...(message !== undefined ? { message: message.slice(0, MAX_MESSAGE) } : {}),
        ...(line !== undefined && Number.isFinite(line) ? { line } : {}),
      });
    }
  }
  return tests;
};

/** Extracts the runner's structured report (JUnit XML or Jest JSON) from the end of stdout. */
export const extractTestReport = (
  runner: RunnerKind,
  stdout: string,
): { report: string | null; rest: string } => {
  if (!REPORTS_TESTS.has(runner)) return { report: null, rest: stdout };
  if (runner === "jest") {
    const { json, rest } = extractJestJson(stdout);
    return { report: json, rest };
  }
  const { xml, rest } = extractJunit(stdout);
  return { report: xml, rest };
};

/** Parses the report extracted by `extractTestReport` into per-test results. */
export const parseTestReport = (
  runner: RunnerKind,
  report: string,
  options: { readonly shardFiles?: ReadonlyArray<string>; readonly rootDir?: string } = {},
): Array<TestCaseResult> | null => {
  if (runner === "jest") return parseJestJson(report, options);
  return parseJunit(report, { zeroBasedLines: runner === "pytest" });
};
