import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { parseFileTimings, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { jvmCommand } from "../src/services/jvm.ts";
import {
  extractJunit,
  extractPlaywrightJson,
  extractTestReport,
  parseGoTestJson,
  parseJunit,
  parseNextestJson,
  parsePlaywrightJson,
  REPORTS_TESTS,
} from "../src/services/test-report.ts";

// Captured `go test -json` output with pass, assertion failure, panic error, subtest, and skip.
const GO_TEST_JSON = [
  JSON.stringify({ Time: "2026-01-01T00:00:00.001Z", Action: "start", Package: "example.com/calc" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.002Z", Action: "run", Package: "example.com/calc", Test: "TestAdd" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.002Z", Action: "output", Package: "example.com/calc", Test: "TestAdd", Output: "=== RUN   TestAdd\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.003Z", Action: "output", Package: "example.com/calc", Test: "TestAdd", Output: "--- PASS: TestAdd (0.00s)\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.003Z", Action: "pass", Package: "example.com/calc", Test: "TestAdd", Elapsed: 0.001 }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.004Z", Action: "run", Package: "example.com/calc", Test: "TestSub" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.004Z", Action: "output", Package: "example.com/calc", Test: "TestSub", Output: "=== RUN   TestSub\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.004Z", Action: "output", Package: "example.com/calc", Test: "TestSub", Output: "    calc_test.go:12: expected 2, got 3\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.004Z", Action: "output", Package: "example.com/calc", Test: "TestSub", Output: "--- FAIL: TestSub (0.00s)\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.004Z", Action: "fail", Package: "example.com/calc", Test: "TestSub", Elapsed: 0.001 }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.005Z", Action: "run", Package: "example.com/calc", Test: "TestPanic" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.005Z", Action: "output", Package: "example.com/calc", Test: "TestPanic", Output: "=== RUN   TestPanic\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.005Z", Action: "output", Package: "example.com/calc", Test: "TestPanic", Output: "--- FAIL: TestPanic (0.00s)\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.005Z", Action: "output", Package: "example.com/calc", Test: "TestPanic", Output: "panic: runtime error: index out of range [3] with length 2 [recovered]\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.005Z", Action: "output", Package: "example.com/calc", Test: "TestPanic", Output: "\t/repo/calc/calc_test.go:25 +0x34\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.005Z", Action: "fail", Package: "example.com/calc", Test: "TestPanic", Elapsed: 0.001 }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.006Z", Action: "run", Package: "example.com/calc", Test: "TestPending" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.006Z", Action: "output", Package: "example.com/calc", Test: "TestPending", Output: "    calc_test.go:30: skipping\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.006Z", Action: "skip", Package: "example.com/calc", Test: "TestPending", Elapsed: 0 }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.007Z", Action: "output", Package: "example.com/calc", Output: "FAIL\texample.com/calc\t0.015s\n" }),
  JSON.stringify({ Time: "2026-01-01T00:00:00.007Z", Action: "fail", Package: "example.com/calc", Elapsed: 0.015 }),
].join("\n") + "\n";

// Captured `cargo nextest run --message-format libtest-json` output.
const NEXTEST_JSON = [
  JSON.stringify({ type: "suite", event: "started", test_count: 4 }),
  JSON.stringify({ type: "test", event: "started", name: "calc$tests::adds" }),
  JSON.stringify({ type: "test", event: "ok", name: "calc$tests::adds", exec_time: 0.004 }),
  JSON.stringify({ type: "test", event: "started", name: "calc$tests::subtracts" }),
  JSON.stringify({
    type: "test",
    event: "failed",
    name: "calc$tests::subtracts",
    exec_time: 0.012,
    stdout:
      "\nrunning 1 test\n\nthread 'tests::subtracts' panicked at src/lib.rs:42:9:\nassertion `left == right` failed\n  left: 2\n right: 3\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
  }),
  JSON.stringify({ type: "test", event: "started", name: "calc$tests::panics" }),
  JSON.stringify({
    type: "test",
    event: "failed",
    name: "calc$tests::panics",
    exec_time: 0.003,
    stdout:
      "\nrunning 1 test\n\nthread 'tests::panics' panicked at src/lib.rs:58:14:\ncalled `Option::unwrap()` on a `None` value\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
  }),
  JSON.stringify({ type: "test", event: "started", name: "calc$tests::ignored_one" }),
  JSON.stringify({ type: "test", event: "ignored", name: "calc$tests::ignored_one" }),
  JSON.stringify({ type: "suite", event: "failed", passed: 1, failed: 2, ignored: 1, measured: 0, filtered_out: 0, exec_time: 0.02 }),
].join("\n") + "\n";

// Captured Maven Surefire XML (`target/surefire-reports/TEST-com.acme.CalcTest.xml`).
const SUREFIRE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" name="com.acme.CalcTest" time="0.042" tests="4" errors="1" skipped="1" failures="1">
  <testcase name="adds" classname="com.acme.CalcTest" time="0.004"/>
  <testcase name="subtracts" classname="com.acme.CalcTest" time="0.011">
    <failure message="expected: &lt;2&gt; but was: &lt;3&gt;" type="org.opentest4j.AssertionFailedError">org.opentest4j.AssertionFailedError: expected: &lt;2&gt; but was: &lt;3&gt;
	at com.acme.CalcTest.subtracts(CalcTest.java:18)
</failure>
  </testcase>
  <testcase name="explodes" classname="com.acme.CalcTest" time="0.002">
    <error message="boom" type="java.lang.IllegalStateException">java.lang.IllegalStateException: boom
	at com.acme.CalcTest.explodes(CalcTest.java:24)
</error>
  </testcase>
  <testcase name="pending" classname="com.acme.CalcTest" time="0">
    <skipped message="not yet"/>
  </testcase>
</testsuite>`;

// Captured Gradle XML with untyped `<failure>` and `<error>` tags to verify failure-vs-error distinction.
const GRADLE_UNTYPED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.acme.Alpha" tests="2" skipped="0" failures="1" errors="1" time="0.02">
  <testcase name="checks()" classname="com.acme.Alpha" time="0.01">
    <failure message="values differ">values differ
	at com.acme.Alpha$1.invoke(Specs.kt:14)
</failure>
  </testcase>
  <testcase name="crashes()" classname="com.acme.Alpha" time="0.01">
    <error message="unexpected state">unexpected state
	at com.acme.Alpha.crashes(Specs.kt:21)
</error>
  </testcase>
</testsuite>`;

// Captured Playwright JSON reporter output.
const PLAYWRIGHT_JSON = JSON.stringify({
  config: { rootDir: "/repo" },
  suites: [
    {
      title: "e2e/login.spec.ts",
      file: "e2e/login.spec.ts",
      column: 0,
      line: 0,
      specs: [
        {
          title: "loads home",
          ok: true,
          file: "e2e/login.spec.ts",
          line: 4,
          column: 1,
          tests: [
            {
              expectedStatus: "passed",
              projectName: "chromium",
              status: "expected",
              results: [{ status: "passed", duration: 120, errors: [] }],
            },
          ],
        },
        {
          title: "skipped check",
          ok: true,
          file: "e2e/login.spec.ts",
          line: 8,
          column: 1,
          tests: [
            {
              expectedStatus: "skipped",
              projectName: "chromium",
              status: "skipped",
              results: [{ status: "skipped", duration: 0, errors: [] }],
            },
          ],
        },
      ],
      suites: [
        {
          title: "auth",
          file: "e2e/login.spec.ts",
          line: 11,
          column: 6,
          specs: [
            {
              title: "rejects bad password",
              ok: false,
              file: "e2e/login.spec.ts",
              line: 12,
              column: 3,
              tests: [
                {
                  expectedStatus: "passed",
                  projectName: "chromium",
                  status: "unexpected",
                  results: [
                    {
                      status: "failed",
                      duration: 520,
                      error: {
                        message: "\u001b[31mError: expect(locator).toBeVisible() failed\u001b[0m\nExpected: visible\nReceived: hidden",
                        stack: "Error: expect(locator).toBeVisible() failed\n    at /repo/e2e/login.spec.ts:15:34",
                        location: { file: "/repo/e2e/login.spec.ts", line: 15, column: 34 },
                      },
                    },
                  ],
                },
              ],
            },
            {
              title: "times out on modal",
              ok: false,
              file: "e2e/login.spec.ts",
              line: 19,
              column: 3,
              tests: [
                {
                  expectedStatus: "passed",
                  projectName: "chromium",
                  status: "unexpected",
                  results: [
                    {
                      status: "timedOut",
                      duration: 30000,
                      error: {
                        message: "Test timeout of 30000ms exceeded.",
                        location: { file: "/repo/e2e/login.spec.ts", line: 21, column: 5 },
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  errors: [],
  stats: { expected: 1, skipped: 1, unexpected: 2, flaky: 0 },
});

describe("REPORTS_TESTS includes all structured runners", () => {
  test("includes go-test, cargo-nextest, maven, gradle, and playwright", () => {
    for (const runner of ["go-test", "cargo-nextest", "maven", "gradle", "playwright"] as const) {
      expect(REPORTS_TESTS.has(runner)).toBe(true);
    }
  });
});

describe("go-test -json reporter", () => {
  test("parses pass, assertion failure, panic error, skip, and file/line", () => {
    const tests = parseGoTestJson(GO_TEST_JSON)!;
    expect(tests).toEqual([
      { id: "example.com/calc::TestAdd", file: "example.com/calc", name: "TestAdd", status: "passed" },
      {
        id: "example.com/calc::TestSub",
        file: "calc_test.go",
        name: "TestSub",
        status: "failed",
        kind: "failure",
        message: "calc_test.go:12: expected 2, got 3",
        line: 12,
      },
      {
        id: "example.com/calc::TestPanic",
        file: "/repo/calc/calc_test.go",
        name: "TestPanic",
        status: "failed",
        kind: "error",
        message: "panic: runtime error: index out of range [3] with length 2 [recovered]\n/repo/calc/calc_test.go:25 +0x34",
        line: 25,
      },
      { id: "example.com/calc::TestPending", file: "example.com/calc", name: "TestPending", status: "skipped" },
    ]);
  });

  test("degrades to null when missing or truncated (128 KiB limit)", () => {
    expect(parseGoTestJson("")).toBeNull();
    expect(parseGoTestJson("FAIL\texample.com/calc [build failed]\n")).toBeNull();
    const truncated = `${GO_TEST_JSON.slice(0, 400)}\n... [truncated 1024 chars]`;
    expect(parseGoTestJson(truncated)).toBeNull();
    // Complete JSON lines missing final package result are also treated as truncated.
    const cutBeforePkgEnd = GO_TEST_JSON.split("\n").slice(0, 6).join("\n");
    expect(parseGoTestJson(cutBeforePkgEnd)).toBeNull();
  });

  test("parseOutput and parseFileTimings work on go test -json output", async () => {
    const detector = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* RunnerDetector;
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
    expect(detector.parseOutput("go-test", GO_TEST_JSON, "", 1)).toEqual({ passed: 1, failed: 2, skipped: 1 });
    expect(parseFileTimings("go-test", GO_TEST_JSON, "", ["./calc"])).toEqual({ "./calc": 15 });
    // Degrades to counts when truncated.
    const truncated = `${GO_TEST_JSON.slice(0, 900)}\n... [truncated 500 chars]`;
    const counts = detector.parseOutput("go-test", truncated, "", 1);
    expect(counts.passed).toBeGreaterThanOrEqual(1);
    expect(counts.failed).toBeGreaterThanOrEqual(1);
    // buildShardCommand asks for -json.
    const { cmd } = detector.buildShardCommand({ rootDir: "/x", runner: "go-test", files: ["./calc"], shardIndex: 0, shardCount: 1 });
    expect(cmd).toContain("-json");
  });
});

describe("cargo-nextest libtest-json reporter", () => {
  test("parses pass, assertion failure, panic error, ignored, and file/line", () => {
    const tests = parseNextestJson(NEXTEST_JSON)!;
    expect(tests).toEqual([
      { id: "calc::tests::adds", file: "calc", name: "tests::adds", status: "passed" },
      {
        id: "calc::tests::subtracts",
        file: "src/lib.rs",
        name: "tests::subtracts",
        status: "failed",
        kind: "failure",
        message: "assertion `left == right` failed\n  left: 2\n right: 3",
        line: 42,
      },
      {
        id: "calc::tests::panics",
        file: "src/lib.rs",
        name: "tests::panics",
        status: "failed",
        kind: "error",
        message: "called `Option::unwrap()` on a `None` value",
        line: 58,
      },
      { id: "calc::tests::ignored_one", file: "calc", name: "tests::ignored_one", status: "skipped" },
    ]);
  });

  test("degrades to null when missing or truncated", () => {
    expect(parseNextestJson("")).toBeNull();
    const truncated = `${NEXTEST_JSON.slice(0, 350)}\n... [truncated 900 chars]`;
    expect(parseNextestJson(truncated)).toBeNull();
    // Missing closing suite event means truncated stream.
    const noSuiteEnd = NEXTEST_JSON.trimEnd().split("\n").slice(0, -1).join("\n");
    expect(parseNextestJson(noSuiteEnd)).toBeNull();
  });

  test("buildShardCommand enables libtest-json and parseOutput degrades to counts on truncated stream", async () => {
    const detector = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* RunnerDetector;
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
    const { cmd, env } = detector.buildShardCommand({ rootDir: "/x", runner: "cargo-nextest", files: [], shardIndex: 0, shardCount: 2 });
    expect(cmd).toContain("--message-format");
    expect(cmd).toContain("libtest-json");
    expect(env.NEXTEST_EXPERIMENTAL_LIBTEST_JSON).toBe("1");

    const truncated = `${NEXTEST_JSON.slice(0, 500)}\n... [truncated 900 chars]`;
    expect(parseNextestJson(truncated)).toBeNull();
    expect(detector.parseOutput("cargo-nextest", truncated, "", 100)).toEqual({ passed: 1, failed: 1, skipped: 0 });
  });
});

describe("maven and gradle surefire XML reporter", () => {
  test("parses standalone surefire XML with <failure> vs <error> and JVM stack frame lines", () => {
    const tests = parseJunit(SUREFIRE_XML)!;
    expect(tests).toEqual([
      { id: "com.acme.CalcTest::adds", file: "com.acme.CalcTest", name: "adds", status: "passed" },
      {
        id: "com.acme.CalcTest::subtracts",
        file: "com.acme.CalcTest",
        name: "subtracts",
        status: "failed",
        kind: "org.opentest4j.AssertionFailedError",
        message: "expected: <2> but was: <3>",
        line: 18,
      },
      {
        id: "com.acme.CalcTest::explodes",
        file: "com.acme.CalcTest",
        name: "explodes",
        status: "failed",
        kind: "java.lang.IllegalStateException",
        message: "boom",
        line: 24,
      },
      { id: "com.acme.CalcTest::pending", file: "com.acme.CalcTest", name: "pending", status: "skipped" },
    ]);
  });

  test("falls back to failure vs error tag when type is omitted, and resolves Kotlin file lines", () => {
    const tests = parseJunit(GRADLE_UNTYPED_XML)!;
    expect(tests).toEqual([
      {
        id: "com.acme.Alpha::checks()",
        file: "com.acme.Alpha",
        name: "checks()",
        status: "failed",
        kind: "failure",
        message: "values differ",
        line: 14,
      },
      {
        id: "com.acme.Alpha::crashes()",
        file: "com.acme.Alpha",
        name: "crashes()",
        status: "failed",
        kind: "error",
        message: "unexpected state",
        line: 21,
      },
    ]);
  });

  test("jvmCommand emits surefire XML reports on stdout and extractTestReport strips them cleanly", () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-surefire-"));
    try {
      const mvnw = Path.join(dir, "mvnw");
      Fs.writeFileSync(
        mvnw,
        [
          "#!/bin/sh",
          "mkdir -p target/surefire-reports",
          `cat > target/surefire-reports/TEST-com.acme.CalcTest.xml <<'XML'\n${SUREFIRE_XML}\nXML`,
          'echo "[INFO] Tests run: 4, Failures: 1, Errors: 1, Skipped: 1"',
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );
      const proc = Bun.spawnSync(jvmCommand("maven", ["./mvnw", "test"], 1), { cwd: dir });
      expect(proc.exitCode).toBe(1);
      const extracted = extractTestReport("maven", proc.stdout.toString());
      expect(extracted.stdout.trim()).toBe("[INFO] Tests run: 4, Failures: 1, Errors: 1, Skipped: 1");
      expect(extracted.tests?.map((t) => [t.id, t.status, t.kind, t.line])).toEqual([
        ["com.acme.CalcTest::adds", "passed", undefined, undefined],
        ["com.acme.CalcTest::subtracts", "failed", "org.opentest4j.AssertionFailedError", 18],
        ["com.acme.CalcTest::explodes", "failed", "java.lang.IllegalStateException", 24],
        ["com.acme.CalcTest::pending", "skipped", undefined, undefined],
      ]);

      // Truncated XML degrades to null and keeps stdout for counts.
      const truncated = `${proc.stdout.toString().slice(0, 260)}\n... [truncated 500 chars]`;
      expect(extractJunit(truncated).xml).toBeNull();
      expect(extractTestReport("maven", truncated).tests).toBeNull();

      // Gradle emits XML from build/test-results/*/TEST-*.xml.
      const gradlew = Path.join(dir, "gradlew");
      Fs.writeFileSync(
        gradlew,
        [
          "#!/bin/sh",
          "mkdir -p build/test-results/test",
          `cat > build/test-results/test/TEST-com.acme.Alpha.xml <<'XML'\n${GRADLE_UNTYPED_XML}\nXML`,
          'echo "[testfaf] passed=0 failed=2 skipped=0" >&2',
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );
      const gradleProc = Bun.spawnSync(jvmCommand("gradle", ["./gradlew", "test"], 1), { cwd: dir });
      expect(gradleProc.exitCode).toBe(1);
      const gradleExtracted = extractTestReport("gradle", gradleProc.stdout.toString());
      expect(gradleExtracted.tests?.map((t) => [t.id, t.kind, t.line])).toEqual([
        ["com.acme.Alpha::checks()", "failure", 14],
        ["com.acme.Alpha::crashes()", "error", 21],
      ]);
    } finally {
      Fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("playwright JSON reporter", () => {
  test("parses pass, skip, assertion failure, timeout error, and file/line", () => {
    const tests = parsePlaywrightJson(PLAYWRIGHT_JSON)!;
    expect(tests).toEqual([
      { id: "e2e/login.spec.ts::loads home", file: "e2e/login.spec.ts", name: "loads home", status: "passed", line: 4 },
      { id: "e2e/login.spec.ts::skipped check", file: "e2e/login.spec.ts", name: "skipped check", status: "skipped", line: 8 },
      {
        id: "e2e/login.spec.ts::auth > rejects bad password",
        file: "e2e/login.spec.ts",
        name: "auth > rejects bad password",
        status: "failed",
        kind: "AssertionError",
        message: "Error: expect(locator).toBeVisible() failed\nExpected: visible\nReceived: hidden",
        line: 15,
      },
      {
        id: "e2e/login.spec.ts::auth > times out on modal",
        file: "e2e/login.spec.ts",
        name: "auth > times out on modal",
        status: "failed",
        kind: "TimeoutError",
        message: "Test timeout of 30000ms exceeded.",
        line: 21,
      },
    ]);
  });

  test("extracts JSON report from stdout and degrades on truncation", () => {
    const wrapped = `Running 4 tests using 1 worker\n  2 failed\n  1 passed (1.2s)\n__TESTFAF_PLAYWRIGHT_JSON_START__\n${PLAYWRIGHT_JSON}\n__TESTFAF_PLAYWRIGHT_JSON_END__\n`;
    const extracted = extractPlaywrightJson(wrapped);
    expect(extracted.json).toBe(PLAYWRIGHT_JSON);
    expect(extracted.rest).toContain("1 passed (1.2s)");
    expect(extracted.rest).not.toContain("__TESTFAF_PLAYWRIGHT_JSON_START__");

    const truncated = `${wrapped.slice(0, 300)}\n... [truncated 2048 chars]`;
    expect(extractPlaywrightJson(truncated)).toEqual({ json: null, rest: truncated });
    expect(extractTestReport("playwright", truncated).tests).toBeNull();
    expect(parsePlaywrightJson("{not json")).toBeNull();
  });

  test("buildShardCommand wraps playwright with json reporter and keeps missing-runner message", async () => {
    const detector = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* RunnerDetector;
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
    const { cmd } = detector.buildShardCommand({
      rootDir: "/x",
      runner: "playwright",
      files: ["e2e/login.spec.ts"],
      shardIndex: 0,
      shardCount: 1,
    });
    const proc = Bun.spawn(cmd.map((a) => (a === "playwright" ? "testfaf-no-such-pw" : a)), { stderr: "pipe", stdout: "pipe" });
    expect(await proc.exited).toBe(127);
    expect(await new Response(proc.stderr).text()).toBe(
      "[testfaf] testfaf-no-such-pw not found: install it to run these tests\n",
    );
  });
});
