/**
 * Per-test results from a runner's structured report (JUnit/Surefire XML, `go test -json`,
 * `cargo nextest` `libtest-json`, and Playwright's JSON reporter). Shard counts come from
 * `parseOutput`; this adds what each test did, which fail-before and `failedTests` need.
 */
import type { RunnerKind, ShardResult, TestCaseResult } from "../schema.ts";

/** Failure messages are cut to this many characters. */
const MAX_MESSAGE = 300;

/** Output truncation suffix appended by `backend.ts` at the 128 KiB limit. */
const TRUNCATED_MARKER = "\n... [truncated ";

/** Delimiters wrapping Playwright's JSON report when appended to shard stdout. */
export const PLAYWRIGHT_JSON_START = "__TESTFAF_PLAYWRIGHT_JSON_START__";
export const PLAYWRIGHT_JSON_END = "__TESTFAF_PLAYWRIGHT_JSON_END__";

/** Runners whose shard command asks for a structured per-test report. */
export const REPORTS_TESTS: ReadonlySet<RunnerKind> = new Set<RunnerKind>([
  "bun",
  "vitest",
  "pytest",
  "rstest",
  "maestro",
  "go-test",
  "cargo-nextest",
  "maven",
  "gradle",
  "playwright",
]);

/** Runners fail-before judges. Narrower than `REPORTS_TESTS` until it is checked on each. */
export const FAIL_BEFORE_RUNNERS: ReadonlySet<RunnerKind> = new Set<RunnerKind>(["bun"]);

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

/** pytest and Playwright messages often start with the exception, e.g. `ValueError: …`. */
const kindFromMessage = (message: string | undefined): string | undefined =>
  message?.match(/^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Failed)):/)?.[1];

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
 * The JUnit/Surefire XML report at the end of `stdout`, and what came before it. A report cut
 * off by the 128 KiB output limit is not one: it stays in `rest`.
 */
export const extractJunit = (stdout: string): { xml: string | null; rest: string } => {
  const start = stdout.lastIndexOf("<?xml");
  if (start < 0) return { xml: null, rest: stdout };
  const xml = stdout.slice(start).trimEnd();
  const isSuites = /^<\?xml[^>]*\?>\s*<testsuites\b/.test(xml) && xml.endsWith("</testsuites>");
  const isSuite = /^<\?xml[^>]*\?>\s*<testsuite\b/.test(xml) && xml.endsWith("</testsuite>");
  if (!isSuites && !isSuite) return { xml: null, rest: stdout };
  return { xml, rest: stdout.slice(0, start) };
};

/**
 * Every test case in a JUnit or Surefire XML report, in order. A test's id is
 * `file::describe > … > name`. A file that failed to load has no test cases, or from bun 1.5
 * one named "(unhandled error)". Null when it is not a JUnit/Surefire report.
 */
export const parseJunit = (
  xml: string,
  options: {
    /** pytest writes 0-based `line` attributes; everyone else 1-based. */
    readonly zeroBasedLines?: boolean;
  } = {},
): Array<TestCaseResult> | null => {
  if (!/<testsuites?\b/.test(xml)) return null;
  const tests: Array<TestCaseResult> = [];
  /** Names of the open `<testsuite>` elements: the file/class, then each describe block. */
  const suites: Array<string> = [];
  let current: {
    open: Record<string, string>;
    status: TestCaseResult["status"];
    failure?: { tag: "failure" | "error"; attrs: Record<string, string>; body: string };
  } | null = null;

  const finish = () => {
    if (!current) return;
    const file = current.open.file ?? suites[0] ?? current.open.classname ?? "";
    // pytest (xunit1) names the class only in `classname`: `tests.test_x.TestGroup` for
    // `tests/test_x.py`. Keep it, so two classes' `test_a` stay two tests.
    const module = file.endsWith(".py") ? file.slice(0, -3).replace(/\//g, ".") : null;
    const classname = current.open.classname;
    const cls =
      module && classname?.startsWith(`${module}.`) ? classname.slice(module.length + 1).split(".") : [];
    const name = [...suites.slice(1), ...cls, current.open.name ?? ""].join(" > ");
    const failure = current.failure;
    const body = failure ? decode(failure.body) : "";
    const message = failure ? (failure.attrs.message ?? body).trim() || undefined : undefined;
    // The failing frame in the test file says more than the line the test starts on.
    const directFrame = failure && file ? body.match(new RegExp(`${escapeRegExp(file)}:(\\d+)`))?.[1] : undefined;
    const jvmTarget = classname || file;
    const jvmFrame =
      !directFrame && failure && jvmTarget
        ? body.match(new RegExp(`\\bat\\s+${escapeRegExp(jvmTarget)}(?:\\$|\\.)[^\\n]*\\([^:()]+:(\\d+)\\)`))?.[1]
        : undefined;
    const frame = directFrame ?? jvmFrame;
    const startLine =
      current.open.line !== undefined && options.zeroBasedLines ? String(Number(current.open.line) + 1) : current.open.line;
    const line = frame ?? startLine;
    const kind = failure?.attrs.type ?? kindFromMessage(message) ?? failure?.tag;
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
      current.failure ??= { tag: name, attrs: attrs(raw), body };
    } else if (current && !closing && name === "skipped" && current.status !== "failed") {
      current.status = "skipped";
    }
  }
  return tests;
};

interface GoTestEvent {
  readonly Action?: string;
  readonly Package?: string;
  readonly Test?: string;
  readonly Output?: string;
  readonly Elapsed?: number;
}

/**
 * Parses `go test -json` NDJSON output into per-test results. Returns null when the output is
 * empty, not valid JSON lines, a build error, or truncated before every package finishes.
 */
export const parseGoTestJson = (stdout: string): Array<TestCaseResult> | null => {
  if (!stdout.trim() || stdout.includes(TRUNCATED_MARKER)) return null;
  const seenPackages = new Set<string>();
  const finishedPackages = new Set<string>();
  const outputs = new Map<string, Array<string>>();
  const tests: Array<TestCaseResult> = [];

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev: GoTestEvent;
    try {
      ev = JSON.parse(line) as GoTestEvent;
    } catch {
      return null;
    }
    if (!ev || typeof ev !== "object" || typeof ev.Action !== "string") return null;
    if (ev.Action === "build-fail") return null;
    const pkg = typeof ev.Package === "string" ? ev.Package : "";
    if (pkg) seenPackages.add(pkg);

    if (typeof ev.Test === "string" && ev.Test.length > 0) {
      const key = `${pkg}\0${ev.Test}`;
      if (ev.Action === "output" && typeof ev.Output === "string") {
        const list = outputs.get(key);
        if (list) list.push(ev.Output);
        else outputs.set(key, [ev.Output]);
      } else if (ev.Action === "pass" || ev.Action === "fail" || ev.Action === "skip") {
        const id = `${pkg}::${ev.Test}`;
        if (ev.Action === "pass" || ev.Action === "skip") {
          tests.push({
            id,
            file: pkg,
            name: ev.Test,
            status: ev.Action === "pass" ? "passed" : "skipped",
          });
        } else {
          const joined = Bun.stripANSI((outputs.get(key) ?? []).join(""));
          const cleanedLines = joined
            .split("\n")
            .map((l) => l.trim())
            .filter(
              (l) =>
                l.length > 0 &&
                !/^(?:=== (?:RUN|PAUSE|CONT)\b|--- (?:FAIL|PASS|SKIP):)/.test(l),
            );
          const assertionLoc = joined.match(/^\s*([^\s:]+\.go):(\d+):/m);
          const stackLoc = !assertionLoc ? joined.match(/^\s*([^\s:]+\.go):(\d+)\b/m) : null;
          const loc = assertionLoc ?? stackLoc;
          const file = loc?.[1] ?? pkg;
          const lineNum = loc ? Number(loc[2]) : undefined;
          const kind = /\bpanic:/i.test(joined) ? "error" : "failure";
          const message = cleanedLines.join("\n").trim() || undefined;
          tests.push({
            id,
            file,
            name: ev.Test,
            status: "failed",
            kind,
            ...(message !== undefined ? { message: message.slice(0, MAX_MESSAGE) } : {}),
            ...(lineNum !== undefined && Number.isFinite(lineNum) ? { line: lineNum } : {}),
          });
        }
      }
    } else if (pkg && (ev.Action === "pass" || ev.Action === "fail" || ev.Action === "skip")) {
      finishedPackages.add(pkg);
    }
  }

  if (seenPackages.size === 0) return null;
  for (const pkg of seenPackages) {
    if (!finishedPackages.has(pkg)) return null;
  }
  return tests;
};

interface NextestEvent {
  readonly type?: string;
  readonly event?: string;
  readonly name?: string;
  readonly stdout?: string;
  readonly reason?: string;
}

/**
 * Parses `cargo nextest run --message-format libtest-json` output. Returns null when the stream
 * is empty, invalid, or truncated before the closing `suite` event.
 */
export const parseNextestJson = (stdout: string): Array<TestCaseResult> | null => {
  if (!stdout.trim() || stdout.includes(TRUNCATED_MARKER)) return null;
  const tests: Array<TestCaseResult> = [];
  let suiteEnded = false;

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev: NextestEvent;
    try {
      ev = JSON.parse(line) as NextestEvent;
    } catch {
      return null;
    }
    if (!ev || typeof ev !== "object" || typeof ev.type !== "string" || typeof ev.event !== "string") return null;

    if (ev.type === "suite" && (ev.event === "ok" || ev.event === "failed")) {
      suiteEnded = true;
      continue;
    }
    if (ev.type !== "test" || (ev.event !== "ok" && ev.event !== "failed" && ev.event !== "ignored")) continue;

    const rawName = typeof ev.name === "string" ? ev.name : "";
    const sep = rawName.indexOf("$");
    const binary = sep >= 0 ? rawName.slice(0, sep) : "";
    const name = sep >= 0 ? rawName.slice(sep + 1) : rawName;
    const id = binary ? `${binary}::${name}` : name;

    if (ev.event === "ok" || ev.event === "ignored") {
      tests.push({
        id,
        file: binary,
        name,
        status: ev.event === "ok" ? "passed" : "skipped",
      });
      continue;
    }

    const out = Bun.stripANSI(typeof ev.stdout === "string" ? ev.stdout : "");
    // Rust 1.73+: `thread '...' panicked at src/lib.rs:42:9:\n<msg>`
    const modern = out.match(/panicked at ([^:\n]+):(\d+):\d+:\n([\s\S]*)/);
    // Older Rust: `thread '...' panicked at '<msg>', src/lib.rs:42:9`
    const legacy = !modern ? out.match(/panicked at '([\s\S]*?)',\s*([^:\n]+):(\d+):\d+/) : null;
    const panicFile = modern?.[1] ?? legacy?.[2];
    const panicLine = modern ? Number(modern[2]) : legacy ? Number(legacy[3]) : undefined;
    const rawMsg = (modern?.[3] ?? legacy?.[1] ?? out.replace(/^\s*running \d+ tests?\s*/i, ""))
      .replace(/\nnote: run with `RUST_BACKTRACE=[\s\S]*$/, "")
      .replace(/\nstack backtrace:[\s\S]*$/, "")
      .trim();
    const message = rawMsg || undefined;
    const kind =
      ev.reason === "timeout" || /timed out/i.test(out)
        ? "TimeoutError"
        : rawMsg && /^assertion\b/i.test(rawMsg)
          ? "failure"
          : "error";

    tests.push({
      id,
      file: panicFile ?? binary,
      name,
      status: "failed",
      kind,
      ...(message !== undefined ? { message: message.slice(0, MAX_MESSAGE) } : {}),
      ...(panicLine !== undefined && Number.isFinite(panicLine) ? { line: panicLine } : {}),
    });
  }

  return suiteEnded ? tests : null;
};

/**
 * Extracts the Playwright JSON report delimited at the end of `stdout`. If missing or cut off
 * by the 128 KiB output limit, returns `json: null` and leaves `stdout` untouched.
 */
export const extractPlaywrightJson = (stdout: string): { json: string | null; rest: string } => {
  const start = stdout.lastIndexOf(PLAYWRIGHT_JSON_START);
  if (start < 0) return { json: null, rest: stdout };
  const bodyStart = start + PLAYWRIGHT_JSON_START.length;
  const end = stdout.indexOf(PLAYWRIGHT_JSON_END, bodyStart);
  if (end < 0) return { json: null, rest: stdout };
  const json = stdout.slice(bodyStart, end).trim();
  const rest = stdout.slice(0, start) + stdout.slice(end + PLAYWRIGHT_JSON_END.length).replace(/^\r?\n/, "");
  return { json: json || null, rest };
};

interface PlaywrightError {
  readonly message?: string;
  readonly stack?: string;
  readonly location?: { readonly file?: string; readonly line?: number };
}

interface PlaywrightResult {
  readonly status?: string;
  readonly error?: PlaywrightError;
  readonly errors?: ReadonlyArray<PlaywrightError>;
}

interface PlaywrightTest {
  readonly projectName?: string;
  readonly status?: string;
  readonly results?: ReadonlyArray<PlaywrightResult>;
}

interface PlaywrightSpec {
  readonly title?: string;
  readonly file?: string;
  readonly line?: number;
  readonly tests?: ReadonlyArray<PlaywrightTest>;
}

interface PlaywrightSuite {
  readonly title?: string;
  readonly file?: string;
  readonly specs?: ReadonlyArray<PlaywrightSpec>;
  readonly suites?: ReadonlyArray<PlaywrightSuite>;
}

/** Parses Playwright's JSON reporter output into per-test results, or null when invalid. */
export const parsePlaywrightJson = (raw: string): Array<TestCaseResult> | null => {
  if (!raw.trim() || raw.includes(TRUNCATED_MARKER)) return null;
  let parsed: { readonly suites?: ReadonlyArray<PlaywrightSuite> };
  try {
    parsed = JSON.parse(raw) as { readonly suites?: ReadonlyArray<PlaywrightSuite> };
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.suites)) return null;

  const tests: Array<TestCaseResult> = [];

  const walk = (suite: PlaywrightSuite, describes: ReadonlyArray<string>, parentFile: string) => {
    const suiteFile = suite.file || parentFile;
    const nextDescribes =
      suite.title && suite.title !== suiteFile && suite.title !== suite.file
        ? [...describes, suite.title]
        : describes;

    for (const spec of suite.specs ?? []) {
      const file = spec.file || suiteFile;
      const specTests = spec.tests ?? [];
      const multiProject = specTests.length > 1;
      for (const t of specTests) {
        const baseName = [...nextDescribes, spec.title ?? ""].filter(Boolean).join(" > ");
        const name = multiProject && t.projectName ? `${baseName} [${t.projectName}]` : baseName;
        const id = `${file}::${name}`;
        const results = t.results ?? [];
        const last = results.at(-1);

        let status: TestCaseResult["status"];
        if (t.status === "skipped" || last?.status === "skipped") {
          status = "skipped";
        } else if (t.status === "expected" || t.status === "flaky") {
          status = "passed";
        } else if (
          t.status === "unexpected" ||
          last?.status === "failed" ||
          last?.status === "timedOut" ||
          last?.status === "interrupted"
        ) {
          status = "failed";
        } else {
          status = "passed";
        }

        const specLine = typeof spec.line === "number" && spec.line > 0 ? spec.line : undefined;
        if (status !== "failed") {
          tests.push({
            id,
            file,
            name,
            status,
            ...(specLine !== undefined ? { line: specLine } : {}),
          });
          continue;
        }

        const failResult =
          [...results].reverse().find((r) => r.status === "failed" || r.status === "timedOut" || r.status === "interrupted") ??
          last;
        const err = failResult?.error ?? failResult?.errors?.[0];
        const rawMsg = typeof err?.message === "string" ? Bun.stripANSI(err.message).trim() : undefined;
        const message = rawMsg || undefined;
        const kind =
          failResult?.status === "timedOut" || (rawMsg && /Test timeout|Timeout \d+ms exceeded|timed out/i.test(rawMsg))
            ? "TimeoutError"
            : rawMsg && /\bexpect\(/i.test(rawMsg)
              ? "AssertionError"
              : kindFromMessage(rawMsg) ?? "error";
        const errLine = typeof err?.location?.line === "number" && err.location.line > 0 ? err.location.line : undefined;
        const stackMatch =
          !errLine && typeof err?.stack === "string" && file
            ? Bun.stripANSI(err.stack).match(new RegExp(`${escapeRegExp(file)}:(\\d+)`))?.[1]
            : undefined;
        const stackLine = stackMatch !== undefined ? Number(stackMatch) : undefined;
        const line = errLine ?? (stackLine !== undefined && Number.isFinite(stackLine) ? stackLine : undefined) ?? specLine;

        tests.push({
          id,
          file,
          name,
          status: "failed",
          kind,
          ...(message !== undefined ? { message: message.slice(0, MAX_MESSAGE) } : {}),
          ...(line !== undefined ? { line } : {}),
        });
      }
    }

    for (const child of suite.suites ?? []) walk(child, nextDescribes, suiteFile);
  };

  for (const suite of parsed.suites) walk(suite, [], "");
  return tests;
};

/**
 * Extracts and parses a runner's structured per-test report from `stdout`, returning the test
 * cases (or null when missing/truncated) and the cleaned `stdout` for count parsing and display.
 */
export const extractTestReport = (
  runner: RunnerKind,
  stdout: string,
): { readonly tests: Array<TestCaseResult> | null; readonly stdout: string } => {
  if (runner === "go-test") return { tests: parseGoTestJson(stdout), stdout };
  if (runner === "cargo-nextest") return { tests: parseNextestJson(stdout), stdout };
  if (runner === "playwright") {
    const { json, rest } = extractPlaywrightJson(stdout);
    return { tests: json !== null ? parsePlaywrightJson(json) : null, stdout: rest };
  }
  const { xml, rest } = extractJunit(stdout);
  return { tests: xml !== null ? parseJunit(xml, { zeroBasedLines: runner === "pytest" }) : null, stdout: rest };
};
