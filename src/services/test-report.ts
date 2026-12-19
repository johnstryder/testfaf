/**
 * Per-test results from a runner's JUnit report. Shard counts come from `parseOutput`; this
 * adds what each test did, which fail-before needs to judge single tests.
 */
import type { RunnerKind, TestCaseResult } from "../schema.ts";

/** Failure messages are cut to this many characters. */
const MAX_MESSAGE = 300;

/** Runners whose shard command asks for a JUnit report on stdout. */
export const REPORTS_TESTS: ReadonlySet<RunnerKind> = new Set<RunnerKind>(["bun"]);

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
 * A file that failed to load has no test cases at all. Null when it is not a JUnit report.
 */
export const parseJunit = (xml: string): Array<TestCaseResult> | null => {
  if (!/<testsuites\b/.test(xml)) return null;
  const tests: Array<TestCaseResult> = [];
  /** Names of the open `<testsuite>` elements: the file, then each describe block. */
  const suites: Array<string> = [];
  let current: { open: Record<string, string>; status: TestCaseResult["status"]; failure?: { attrs: Record<string, string>; body: string } } | null = null;

  const finish = () => {
    if (!current) return;
    const file = current.open.file ?? suites[0] ?? "";
    const name = [...suites.slice(1), current.open.name ?? ""].join(" > ");
    const failure = current.failure;
    const message = failure ? (failure.attrs.message ?? decode(failure.body)).trim() || undefined : undefined;
    // The failing frame in the test file says more than the line the test starts on.
    const frame = failure && file ? decode(failure.body).match(new RegExp(`${escapeRegExp(file)}:(\\d+)`))?.[1] : undefined;
    const line = frame ?? current.open.line;
    tests.push({
      id: `${file}::${name}`,
      file,
      name,
      status: current.status,
      ...(failure?.attrs.type ? { kind: failure.attrs.type } : {}),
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
