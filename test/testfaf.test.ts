import { afterEach, describe, expect, test } from "bun:test";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { defaultTestfafConfig, isFirecrackerAvailable } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = Path.join(
    Os.tmpdir(),
    `${prefix}-${Crypto.randomBytes(5).toString("hex")}`,
  );
  Fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("RunnerDetector auto-detection", () => {
  const detect = (files: Record<string, string>) => {
    const dir = makeTempDir("testfaf-detect");
    for (const [rel, content] of Object.entries(files)) {
      const abs = Path.join(dir, rel);
      Fs.mkdirSync(Path.dirname(abs), { recursive: true });
      Fs.writeFileSync(abs, content, "utf-8");
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const detector = yield* RunnerDetector;
        return yield* detector.detect(dir);
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
  };

  test("detects vitest", async () => {
    const res = await detect({
      "package.json": JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      "vitest.config.ts": "export default {};",
      "src/math.test.ts": "export {};",
    });
    expect(res.kind).toBe("vitest");
    expect(res.testFiles).toEqual(["src/math.test.ts"]);
  });

  test("detects playwright", async () => {
    const res = await detect({
      "package.json": JSON.stringify({
        devDependencies: { "@playwright/test": "^1.50.0" },
      }),
      "playwright.config.ts": "export default {};",
      "e2e/login.spec.ts": "export {};",
    });
    expect(res.kind).toBe("playwright");
    expect(res.testFiles).toEqual(["e2e/login.spec.ts"]);
  });

  test("detects pytest", async () => {
    const res = await detect({
      "pyproject.toml": "[tool.pytest.ini_options]\n",
      "tests/test_billing.py": "def test_ok(): assert True\n",
    });
    expect(res.kind).toBe("pytest");
    expect(res.testFiles).toEqual(["tests/test_billing.py"]);
  });

  test("pytest test files are matched by file name, not by a test_ folder", async () => {
    const res = await detect({
      "pyproject.toml": "[tool.pytest.ini_options]\n",
      "tests/test_lazy/__init__.py": "",
      "tests/test_lazy/type_c.py": "class C: ...\n",
      "tests/test_lazy/test_types.py": "def test_ok(): assert True\n",
      "tests/schema_test.py": "def test_ok(): assert True\n",
    });
    expect(res.testFiles).toEqual(["tests/schema_test.py", "tests/test_lazy/test_types.py"]);
  });

  test("pytest testpaths in pyproject.toml scope the suite", async () => {
    const res = await detect({
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "tests/conftest.py": "",
      "tests/frame_test.py": "def test_ok(): assert True\n",
      "tpch/tests/conftest.py": "",
      "tpch/tests/queries_test.py": "def test_ok(): assert True\n",
    });
    expect(res.testFiles).toEqual(["tests/frame_test.py"]);
  });

  test("pytest testpaths are read from pytest.ini, tox.ini and setup.cfg, globs included", async () => {
    const files = {
      "pyproject.toml": "[project]\nname = 'x'\n",
      "unit/test_a.py": "def test_ok(): assert True\n",
      "pkg/one/tests/test_b.py": "def test_ok(): assert True\n",
      "bench/test_c.py": "def test_ok(): assert True\n",
    };
    const want = ["pkg/one/tests/test_b.py", "unit/test_a.py"];
    const ini = "testpaths =\n    unit\n    pkg/*/tests\nmarkers = slow\n";
    expect((await detect({ ...files, "pytest.ini": `[pytest]\n${ini}` })).testFiles).toEqual(want);
    expect((await detect({ ...files, "tox.ini": `[tox]\nenvlist = py\n\n[pytest]\n${ini}` })).testFiles).toEqual(want);
    expect((await detect({ ...files, "setup.cfg": `[metadata]\nname = x\n\n[tool:pytest]\n${ini}` })).testFiles).toEqual(want);
    // No testpaths anywhere: every test file counts, as a bare `pytest` would collect.
    expect((await detect(files)).testFiles).toEqual(["bench/test_c.py", ...want]);
    // A testpaths naming nothing here is ignored rather than leaving the suite empty.
    expect((await detect({ ...files, "pytest.ini": "[pytest]\ntestpaths = gone\n" })).testFiles).toHaveLength(3);
  });

  test("detects go-test by package dir", async () => {
    const res = await detect({
      "go.mod": "module example.com/demo\n",
      "pkg/math/add_test.go": "package math\n",
    });
    expect(res.kind).toBe("go-test");
    expect(res.testFiles).toEqual(["./pkg/math"]);
  });

  test("detects bun test", async () => {
    const res = await detect({
      "bunfig.toml": "[test]\n",
      "test/a.test.ts": `import { test, expect } from "bun:test"; test("ok", () => expect(1).toBe(1));`,
    });
    expect(res.kind).toBe("bun");
    expect(res.testFiles).toEqual(["test/a.test.ts"]);
  });

  test("detects Java Gradle and Maven", async () => {
    const gradle = await detect({
      "build.gradle.kts": "plugins { java }\n",
      "src/test/java/com/acme/BillingTest.java": "class BillingTest {}",
      "src/test/java/com/acme/AuthTest.java": "class AuthTest {}",
    });
    expect(gradle.kind).toBe("gradle");
    expect(gradle.testFiles).toEqual([
      "src/test/java/com/acme/AuthTest.java",
      "src/test/java/com/acme/BillingTest.java",
    ]);

    const maven = await detect({
      "pom.xml": "<project></project>",
      "src/test/java/com/acme/OrderTest.java": "class OrderTest {}",
    });
    expect(maven.kind).toBe("maven");
    expect(maven.testFiles).toEqual(["src/test/java/com/acme/OrderTest.java"]);
  });

  test("detects C/C++ CMake CTest and GoogleTest", async () => {
    const cpp = await detect({
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.20)\nenable_testing()\n",
      "tests/parser_test.cpp": `#include <gtest/gtest.h>\nTEST(Parser, Works) { EXPECT_EQ(1, 1); }\n`,
    });
    expect(cpp.kind).toBe("ctest");
    expect(cpp.suites.map((s) => s.kind)).toContain("ctest");
    expect(cpp.suites.map((s) => s.kind)).toContain("gtest");
    expect(cpp.testFiles).toEqual(["tests/parser_test.cpp"]);
  });

  test("detects Zig, .NET, RSpec, and PHPUnit", async () => {
    const zig = await detect({ "build.zig": "pub fn build() void {}", "src/main.zig": "" });
    expect(zig.kind).toBe("zig-test");

    const dotnet = await detect({ "App.csproj": "<Project />", "Tests/BillingTests.cs": "" });
    expect(dotnet.kind).toBe("dotnet-test");
    expect(dotnet.testFiles).toEqual(["Tests/BillingTests.cs"]);

    const rspec = await detect({ ".rspec": "--color\n", "spec/user_spec.rb": "" });
    expect(rspec.kind).toBe("rspec");
    expect(rspec.testFiles).toEqual(["spec/user_spec.rb"]);

    const php = await detect({ "phpunit.xml": "<phpunit/>", "tests/CartTest.php": "" });
    expect(php.kind).toBe("phpunit");
    expect(php.testFiles).toEqual(["tests/CartTest.php"]);
  });

  test("detects MoonBit by package, the way moon finds packages", async () => {
    const t = 'test "x" { () }';
    const one = await detect({
      "moon.mod": 'name = "u/m"\n',
      "moon.pkg": "",
      "top.mbt": "pub fn f() -> Int { 1 }",
      "inline/moon.pkg": "",
      "inline/a.mbt": t,
      "examples/bb/moon.pkg": "",
      "examples/bb/a_test.mbt": t,
      "legacy/moon.pkg.json": "{}",
      "legacy/a_wbtest.mbt": t,
      "docs/moon.pkg": "",
      "docs/README.mbt.md": "```mbt check\n" + t + "\n```",
      "generated/moon.pkg": 'dev_build(rule: "r", input: "a", output: "b.mbt")',
      "notests/moon.pkg": "",
      "notests/a.mbt": "pub fn f() -> Int { 1 }",
      "nopackage/a.mbt": t,
      "nested/moon.mod": 'name = "u/n"',
      "nested/moon.pkg": "",
      "nested/a.mbt": t,
      "_build/moon.pkg": "",
      "_build/a.mbt": t,
      ".mooncakes/u/dep/moon.pkg": "",
      ".mooncakes/u/dep/a.mbt": t,
    });
    expect(one.kind).toBe("moonbit");
    expect(one.supportsSharding).toBe(true);
    expect(one.testFiles).toEqual(["./docs", "./examples/bb", "./generated", "./inline", "./legacy"]);

    const work = await detect({
      "moon.work": 'members = [\n  "./a",\n  // "./off",\n  "b",\n]\n',
      "a/moon.mod": 'name = "u/a"\nsource = "src"\n',
      "a/src/moon.pkg": "",
      "a/src/a.mbt": t,
      "a/other/moon.pkg": "",
      "a/other/a.mbt": t,
      "b/moon.mod": 'name = "u/b"',
      "b/moon.pkg": "",
      "b/b.mbt": t,
      "off/moon.mod": 'name = "u/off"',
      "off/moon.pkg": "",
      "off/o.mbt": t,
    });
    expect(work.testFiles).toEqual(["./a/src", "./b"]);

    // moonrepo's build tool is called moon too.
    const moonrepo = await detect({ ".moon/workspace.yml": "projects: []", "moon.yml": "", "bun.lock": "", "a.test.ts": "" });
    expect(moonrepo.suites.map((s) => s.kind)).toEqual(["bun"]);
  });

  test("builds the moon test command and reads its counts", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const d = yield* RunnerDetector;
        const { cmd } = d.buildShardCommand({
          rootDir: "/tmp", runner: "moonbit", files: ["./", "./lib"], filter: "a b*", shardIndex: 0, shardCount: 2,
        });
        expect(cmd.slice(-4)).toEqual(["--filter", "a b*", "./", "./lib"]);

        // Real output of moon 0.1.20261207. The first line was printed by a test.
        const parse = (out: string, code = 0) => d.parseOutput("moonbit", out, "", code);
        expect(parse("Total tests: 99, passed: 99, failed: 0.\nTotal tests: 11, passed: 8, failed: 2, skipped: 1.\n", 2)).toEqual({
          passed: 8, failed: 2, skipped: 1,
        });
        expect(parse("Total tests: 2, passed: 2, failed: 0. [wasm]\nTotal tests: 3, passed: 2, failed: 0, skipped: 1. [js]\n")).toEqual({
          passed: 4, failed: 0, skipped: 1,
        });
        expect(parse("Total tests: 0, passed: 0, failed: 0.\n")).toEqual({ passed: 0, failed: 0, skipped: 0 });
        expect(parse("Error: [3002]\n", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });

        const unsupported = "Error: Selected package(s) do not support target backend 'wasm': u/g/js ([js])";
        expect(matchedNoTests("moonbit", unsupported, 255)).toBe(true);
        expect(matchedNoTests("moonbit", "Error: [3002]", 1)).toBe(false);
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
  });

  test("polyglot monorepo detects all suites (vitest + playwright + pytest + cargo)", async () => {
    const res = await detect({
      "package.json": JSON.stringify({
        scripts: { test: "vitest run" },
        devDependencies: { vitest: "^3.0.0", "@playwright/test": "^1.50.0" },
      }),
      "playwright.config.ts": "export default {};",
      "src/calc.test.ts": "export {};",
      "e2e/checkout.spec.ts": "export {};",
      "pyproject.toml": "[tool.pytest.ini_options]\n",
      "backend/test_api.py": "def test_ok(): assert True\n",
      "rust/Cargo.toml": "[package]\nname = \"core\"\n",
      "rust/src/lib.rs": "",
    });
    expect(res.kind).toBe("vitest");
    const kinds = res.suites.map((s) => s.kind);
    expect(kinds).toContain("vitest");
    expect(kinds).toContain("playwright");
    expect(kinds).toContain("pytest");
    expect(kinds.some((k) => k === "cargo-test" || k === "cargo-nextest")).toBe(true);
  });

  test("builds shard commands and parses outputs for Maven, CTest, GTest, RSpec, PHPUnit", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const d = yield* RunnerDetector;

        const mvnCmd = d.buildShardCommand({
          rootDir: "/tmp",
          runner: "maven",
          files: ["src/test/java/AuthTest.java", "src/test/java/PayTest.java"],
          shardIndex: 0,
          shardCount: 2,
        });
        expect(mvnCmd.cmd).toContain("-Dtest=AuthTest,PayTest");
        expect(
          d.parseOutput("maven", "Tests run: 12, Failures: 1, Errors: 0, Skipped: 2", "", 1),
        ).toEqual({ passed: 9, failed: 1, skipped: 2 });

        const ctestCmd = d.buildShardCommand({
          rootDir: "/tmp",
          runner: "ctest",
          files: ["tests/parser_test.cpp", "tests/lexer_test.cpp"],
          allFiles: false,
          shardIndex: 0,
          shardCount: 1,
        });
        expect(ctestCmd.cmd.at(-1)).toContain("-R 'parser_test|lexer_test'");
        expect(
          d.parseOutput("ctest", "100% tests passed, 0 tests failed out of 12", "", 0),
        ).toEqual({ passed: 12, failed: 0, skipped: 0 });
        expect(d.parseOutput("ctest", "100% tests passed out of 12", "", 0)).toEqual({
          passed: 12,
          failed: 0,
          skipped: 0,
        });

        const gtestCmd = d.buildShardCommand({
          rootDir: "/tmp",
          runner: "gtest",
          files: ["tests/parser_test.cpp"],
          allFiles: false,
          shardIndex: 0,
          shardCount: 1,
        });
        expect(gtestCmd.cmd.at(-1)).toContain("'--gtest_filter=*parser_test*'");
        expect(
          d.parseOutput("gtest", "[  PASSED  ] 8 tests.\n[  FAILED  ] 1 test", "", 1),
        ).toEqual({ passed: 8, failed: 1, skipped: 0 });

        expect(
          d.parseOutput("rspec", "14 examples, 2 failures, 1 pending", "", 1),
        ).toEqual({ passed: 11, failed: 2, skipped: 1 });

        expect(
          d.parseOutput("node-test", "✔ one (0.3ms)\nℹ tests 4\nℹ pass 2\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0", "", 1),
        ).toEqual({ passed: 2, failed: 1, skipped: 1 });
        expect(
          d.parseOutput("node-test", "✔ sub/a.test.mjs (27.8ms)\n✔ one (0.3ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0", "", 0).passed,
        ).toBe(1);
        expect(
          d.buildShardCommand({ rootDir: "/tmp", runner: "node-test", files: ["a.test.mjs"], filter: "one", shardIndex: 0, shardCount: 1 }).cmd,
        ).toEqual(["node", "--test", "--test-name-pattern=one", "a.test.mjs"]);

        // Nested worker fan-out caps per shard: playwright, go-test, cargo-nextest.
        const pwCmd = d.buildShardCommand({
          rootDir: "/tmp",
          runner: "playwright",
          files: ["e2e/a.spec.ts", "e2e/b.spec.ts"],
          filter: "login",
          shardIndex: 0,
          shardCount: 4,
        }).cmd;
        expect(pwCmd.slice(1)).toEqual(["test", "--workers=1", "e2e/a.spec.ts", "e2e/b.spec.ts", "-g", "login"]);

        const goCmd = d.buildShardCommand({
          rootDir: "/tmp",
          runner: "go-test",
          files: ["./pkg/a", "./pkg/b"],
          filter: "TestAdd",
          shardIndex: 0,
          shardCount: 4,
        }).cmd;
        expect(goCmd).toEqual(["go", "test", "-v", "-p", "1", "./pkg/a", "./pkg/b", "-run", "TestAdd"]);
        expect(
          d.buildShardCommand({ rootDir: "/tmp", runner: "go-test", files: [], shardIndex: 0, shardCount: 1 }).cmd,
        ).toEqual(["go", "test", "-v", "-p", "1", "./..."]);

        expect(
          d.buildShardCommand({
            rootDir: "/tmp",
            runner: "cargo-nextest",
            files: ["tests/a.rs"],
            shardIndex: 1,
            shardCount: 4,
            jobs: 4,
          }).cmd,
        ).toEqual([
          "cargo",
          "nextest",
          "run",
          "--no-tests=pass",
          "--test-threads",
          "1",
          "--partition",
          "count:2/4",
        ]);
        expect(
          d.buildShardCommand({
            rootDir: "/tmp",
            runner: "cargo-nextest",
            files: ["tests/a.rs"],
            filter: "math",
            shardIndex: 0,
            shardCount: 4,
            jobs: 8,
          }).cmd,
        ).toEqual([
          "cargo",
          "nextest",
          "run",
          "--no-tests=pass",
          "--test-threads",
          "2",
          "--partition",
          "count:1/4",
          "math",
        ]);
        expect(
          d.buildShardCommand({
            rootDir: "/tmp",
            runner: "cargo-nextest",
            files: ["tests/a.rs"],
            shardIndex: 0,
            shardCount: 4,
          }).cmd,
        ).toEqual([
          "cargo",
          "nextest",
          "run",
          "--no-tests=pass",
          "--test-threads",
          "1",
          "--partition",
          "count:1/4",
        ]);
        // The first program often has no tests of its own.
        expect(
          d.parseOutput(
            "cargo-test",
            "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured\ntest result: ok. 3 passed; 0 failed; 1 ignored; 0 measured",
            "",
            0,
          ),
        ).toEqual({ passed: 3, failed: 0, skipped: 1 });
        expect(d.parseOutput("vitest", "test data loaded\n      Tests  2 passed | 1 skipped (3)", "", 0)).toEqual({
          passed: 2,
          failed: 0,
          skipped: 1,
        });
        expect(d.parseOutput("jest", "", "Test Suites: 1 passed, 1 total\nTests:       4 passed, 4 total", 0)).toEqual({
          passed: 4,
          failed: 0,
          skipped: 0,
        });
        expect(d.parseOutput("pytest", "1 xfailed in 0.01s", "", 0).passed).toBe(1);

        // Runs in which nothing ran, though the tool exits 0.
        const none = { passed: 0, failed: 0, skipped: 0 };
        expect(d.parseOutput("dotnet-test", "No test matches the given testcase filter `Name~typo` in /p/bin/T.dll", "", 0)).toEqual(none);
        expect(d.parseOutput("dotnet-test", "No test is available in /p/bin/T.dll. Make sure that test discoverer & executors are registered", "", 0)).toEqual(none);
        expect(d.parseOutput("phpunit", "PHPUnit 10.5.0\n\nNo tests executed!", "", 0)).toEqual(none);
        expect(d.parseOutput("playwright", "Running 2 tests using 1 worker\n\n  2 skipped", "", 0)).toEqual({ ...none, skipped: 2 });
        expect(d.parseOutput("playwright", "  1 flaky\n  3 passed (2.1s)", "", 0)).toEqual({ passed: 4, failed: 0, skipped: 0 });
        expect(d.parseOutput("playwright", "  1 failed\n  2 passed (2.1s)", "", 1)).toEqual({ passed: 2, failed: 1, skipped: 0 });
        expect(d.parseOutput("zig-test", "3 skipped", "", 0)).toEqual({ ...none, skipped: 3 });
        // With no counts at all, exit code 0 still stands for a pass.
        expect(d.parseOutput("zig-test", "", "", 0)).toEqual({ passed: 1, failed: 0, skipped: 0 });

        expect(d.parseOutput("phpunit", "OK (18 tests, 42 assertions)", "", 0)).toEqual({
          passed: 18,
          failed: 0,
          skipped: 0,
        });
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
  });

  test("parses outputs for bun, go-test, cargo-nextest, cargo-test, and gradle", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const d = yield* RunnerDetector;

        // bun
        expect(
          d.parseOutput(
            "bun",
            "bun test v1.3.5\n\ntest/a.test.ts:\n✓ adds numbers [0.12ms]\n» skips one\n\n 1 pass\n 1 skip\n 1 expect() calls\nRan 2 tests across 1 file. [15.00ms]\n",
            "",
            0,
          ),
        ).toEqual({ passed: 1, failed: 0, skipped: 1 });
        expect(
          d.parseOutput(
            "bun",
            " 2 pass\n 1 fail\n 3 expect() calls\nRan 3 tests across 1 file. [20.00ms]\n",
            "",
            1,
          ),
        ).toEqual({ passed: 2, failed: 1, skipped: 0 });

        // go-test
        expect(
          d.parseOutput(
            "go-test",
            "=== RUN   TestOne\n--- PASS: TestOne (0.00s)\n=== RUN   TestTwo\n--- PASS: TestTwo (0.00s)\nPASS\nok  \texample.com/calc\t0.004s\n",
            "",
            0,
          ),
        ).toEqual({ passed: 2, failed: 0, skipped: 0 });
        expect(
          d.parseOutput(
            "go-test",
            "=== RUN   TestAdd\n--- PASS: TestAdd (0.00s)\n=== RUN   TestSub\n--- FAIL: TestSub (0.00s)\n    calc_test.go:12: expected 2, got 3\n=== RUN   TestPending\n--- SKIP: TestPending (0.00s)\nFAIL\nexit status 1\n",
            "",
            1,
          ),
        ).toEqual({ passed: 1, failed: 1, skipped: 1 });

        // cargo-nextest
        expect(
          d.parseOutput(
            "cargo-nextest",
            "",
            "    Starting 3 tests across 1 binary\n        PASS [   0.004s] bench::t_1 test_case_1\n        PASS [   0.003s] bench::t_2 test_case_2\n        SKIP [   0.000s] bench::t_3 test_case_3\n────────────\n     Summary [   0.010s] 2 tests run: 2 passed, 1 skipped\n",
            0,
          ),
        ).toEqual({ passed: 2, failed: 0, skipped: 1 });
        expect(
          d.parseOutput(
            "cargo-nextest",
            "",
            "    Starting 3 tests across 1 binary\n        PASS [   0.004s] bench::t_1 test_case_1\n        FAIL [   0.012s] bench::t_2 test_case_2\n────────────\n     Summary [   0.020s] 2 tests run: 1 passed, 1 failed, 1 skipped\n",
            100,
          ),
        ).toEqual({ passed: 1, failed: 1, skipped: 1 });

        // cargo-test
        expect(
          d.parseOutput(
            "cargo-test",
            "running 4 tests\ntest result: FAILED. 2 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s\n",
            "",
            101,
          ),
        ).toEqual({ passed: 2, failed: 1, skipped: 1 });

        // gradle (with testLogging and without testLogging)
        expect(
          d.parseOutput(
            "gradle",
            "> Task :test\ncom.example.AppTest > testAdd() PASSED\ncom.example.AppTest > testSub() PASSED\ncom.example.AppTest > testSkip() SKIPPED\n\nBUILD SUCCESSFUL in 2s\n",
            "",
            0,
          ),
        ).toEqual({ passed: 2, failed: 0, skipped: 1 });
        expect(
          d.parseOutput(
            "gradle",
            "> Task :test\ncom.example.AppTest > testAdd() PASSED\ncom.example.AppTest > testFail() FAILED\n",
            "FAILURE: Build failed with an exception.\n",
            1,
          ),
        ).toEqual({ passed: 1, failed: 1, skipped: 0 });
        expect(
          d.parseOutput("gradle", "> Task :test\n\nBUILD SUCCESSFUL in 1s\n", "", 0),
        ).toEqual({ passed: 1, failed: 0, skipped: 0 });
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
  });
});

describe("testfaf HTTP + MCP end-to-end", () => {
  test("upload_test -> run_test -> shard cache hit -> modify_test (affected) -> patch", async () => {
    const dataDir = makeTempDir("testfaf-e2e");
    const web = makeWebHandler({ dataDir, maxConcurrency: 4 });

    try {
      // 1. Health & OpenAPI
      const healthRes = await web.handler(new Request("http://local/health"));
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; service: string };
      expect(health.ok).toBe(true);
      expect(health.service).toBe("testfaf");

      const openapiRes = await web.handler(
        new Request("http://local/openapi.json"),
      );
      expect(openapiRes.status).toBe(200);

      // 2. Upload inline workspace with 2 independent modules + tests
      const uploadRes = await web.handler(
        new Request("http://local/v0/upload_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "demo-math",
            files: {
              "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
              "src/mul.ts": "export const mul = (a: number, b: number) => a * b;\n",
              "test/add.test.ts": `import { test, expect } from "bun:test";\nimport { add } from "../src/add.ts";\ntest("adds", () => expect(add(2, 3)).toBe(5));\n`,
              "test/mul.test.ts": `import { test, expect } from "bun:test";\nimport { mul } from "../src/mul.ts";\ntest("multiplies", () => expect(mul(3, 4)).toBe(12));\n`,
            },
          }),
        }),
      );
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as {
        workspaceId: string;
        revisionId: string;
        detected: { kind: string; testFiles: Array<string> };
      };
      expect(uploaded.detected.kind).toBe("bun");
      expect(uploaded.detected.testFiles).toEqual([
        "test/add.test.ts",
        "test/mul.test.ts",
      ]);

      // 3. First run (cold, 2 parallel shards)
      const run1Res = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            shards: 2,
          }),
        }),
      );
      expect(run1Res.status).toBe(200);
      const run1 = (await run1Res.json()) as {
        ok: boolean;
        passed: number;
        failed: number;
        cachedShards: number;
        executedShards: number;
      };
      expect(run1.ok).toBe(true);
      expect(run1.passed).toBe(2);
      expect(run1.failed).toBe(0);
      expect(run1.cachedShards).toBe(0);
      expect(run1.executedShards).toBe(2);

      // 4. Second run (identical snapshot -> 100% cache hit)
      const run2Res = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            shards: 2,
          }),
        }),
      );
      const run2 = (await run2Res.json()) as {
        ok: boolean;
        cachedShards: number;
        executedShards: number;
      };
      expect(run2.ok).toBe(true);
      expect(run2.cachedShards).toBe(2);
      expect(run2.executedShards).toBe(0);

      // 5. Modify only src/add.ts to break add -> affected mode runs ONLY test/add.test.ts
      const modRes = await web.handler(
        new Request("http://local/v0/modify_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            files: {
              "src/add.ts": "export const add = (a: number, b: number) => a - b;\n",
            },
          }),
        }),
      );
      expect(modRes.status).toBe(200);
      const mod = (await modRes.json()) as {
        revisionId: string;
        changedFiles: Array<string>;
      };
      expect(mod.changedFiles).toEqual(["src/add.ts"]);

      const affectedRes = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            mode: "affected",
          }),
        }),
      );
      const affected = (await affectedRes.json()) as {
        ok: boolean;
        failed: number;
        totalTestsSelected: number;
        totalTestsInRepo: number;
      };
      expect(affected.ok).toBe(false);
      expect(affected.failed).toBeGreaterThanOrEqual(1);
      expect(affected.totalTestsSelected).toBe(1);
      expect(affected.totalTestsInRepo).toBe(2);

      // 6. Fix via unified git diff patch and verify green!
      const fixPatch = [
        "--- a/src/add.ts",
        "+++ b/src/add.ts",
        "@@ -1 +1 @@",
        "-export const add = (a: number, b: number) => a - b;",
        "+export const add = (a: number, b: number) => a + b;",
        "",
      ].join("\n");

      const patchRes = await web.handler(
        new Request("http://local/v0/modify_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            patch: fixPatch,
          }),
        }),
      );
      expect(patchRes.status).toBe(200);

      const greenRes = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            mode: "affected",
          }),
        }),
      );
      const green = (await greenRes.json()) as { ok: boolean; passed: number };
      expect(green.ok).toBe(true);
      expect(green.passed).toBe(1);

      // 7. Reject path traversal
      const badPathRes = await web.handler(
        new Request("http://local/v0/modify_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            files: { "../escape.txt": "nope" },
          }),
        }),
      );
      expect(badPathRes.status).toBe(400);
    } finally {
      await web.dispose();
    }
  });

  test("parallel sharding runs 4 slow test files concurrently", async () => {
    const dataDir = makeTempDir("testfaf-shard");
    const web = makeWebHandler({ dataDir, maxConcurrency: 4 });

    try {
      const files: Record<string, string> = {};
      for (let i = 1; i <= 4; i++) {
        files[`test/slow_${i}.test.ts`] = `
          import { test, expect } from "bun:test";
          test("slow ${i}", async () => {
            await Bun.sleep(180);
            expect(${i}).toBe(${i});
          });
        `;
      }
      const upload = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "parallel-4", files }),
          }),
        )
      ).json()) as { workspaceId: string };

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: upload.workspaceId,
              shards: 4,
              noCache: true,
            }),
          }),
        )
      ).json()) as {
        ok: boolean;
        passed: number;
        wallTimeMs: number;
        summedShardMs: number;
        shards: Array<unknown>;
      };

      expect(run.ok).toBe(true);
      expect(run.passed).toBe(4);
      expect(run.shards.length).toBe(4);
      // 4 x ~180ms shards should execute in parallel so summedShardMs > wallTimeMs * 1.8
      expect(run.summedShardMs).toBeGreaterThan(run.wallTimeMs * 1.8);
    } finally {
      await web.dispose();
    }
  });

  test("MCP /mcp exposes upload_test, modify_test, run_test, send_code_diff, and mutate_diff", async () => {
    const dataDir = makeTempDir("testfaf-mcp");
    const web = makeWebHandler({ dataDir, maxConcurrency: 2 });

    try {
      const listRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
            }),
          }),
        )
      ).json()) as { result: { tools: Array<{ name: string }> } };

      expect(listRes.result.tools.map((t) => t.name)).toEqual([
        "upload_test",
        "modify_test",
        "run_test",
        "send_code_diff",
        "mutate_diff",
      ]);

      const upRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "upload_test",
                arguments: {
                  files: {
                    "t.test.ts": `import { test, expect } from "bun:test"; test("mcp", () => expect(2 + 2).toBe(4));`,
                  },
                },
              },
            }),
          }),
        )
      ).json()) as { result: { structuredContent: { workspaceId: string } } };

      const runRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: {
                name: "run_test",
                arguments: {
                  workspaceId: upRes.result.structuredContent.workspaceId,
                },
              },
            }),
          }),
        )
      ).json()) as {
        result: { structuredContent: { ok: boolean; passed: number } };
      };

      expect(runRes.result.structuredContent.ok).toBe(true);
      expect(runRes.result.structuredContent.passed).toBe(1);
    } finally {
      await web.dispose();
    }
  });

  test("Firecracker KVM snapshot restores parallel isolated microVMs (when /dev/kvm + images exist)", async () => {
    const fcProbe = defaultTestfafConfig();
    if (!isFirecrackerAvailable(fcProbe)) {
      return;
    }

    const dataDir = Path.resolve(
      import.meta.dir,
      "..",
      ".testfaf",
      "fc-data",
    );
    const web = makeWebHandler({ dataDir, maxConcurrency: 4 });

    try {
      const files: Record<string, string> = {};
      for (let i = 1; i <= 4; i++) {
        files[`test/kvm_${i}.test.ts`] = `
          import { test, expect } from "bun:test";
          import * as Os from "node:os";
          test("kvm shard ${i}", () => {
            expect(Os.release().startsWith("6.1.")).toBe(true);
            expect(${i} * 10).toBe(${i * 10});
          });
        `;
      }

      const up = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "kvm-4-shards", files }),
          }),
        )
      ).json()) as { workspaceId: string };

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: up.workspaceId,
              shards: 4,
              isolation: "firecracker",
              noCache: true,
            }),
          }),
        )
      ).json()) as {
        ok: boolean;
        isolation: string;
        passed: number;
        failed: number;
        shards: Array<unknown>;
        wallTimeMs: number;
      };

      expect(run.ok).toBe(true);
      expect(run.isolation).toBe("firecracker");
      expect(run.passed).toBe(4);
      expect(run.failed).toBe(0);
      expect(run.shards.length).toBe(4);
      expect(run.wallTimeMs).toBeLessThan(3000);
    } finally {
      await web.dispose();
    }
  });

  test("Cloudflare Sandboxes backend executes parallel shards via Worker HTTP contract", async () => {
    const dataDir = makeTempDir("testfaf-cf");
    let receivedShards = 0;

    // Local mock of deploy/cloudflare/worker.ts
    const mockWorker = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.headers.get("authorization") !== "Bearer cf-secret-123") {
          return new Response("unauthorized", { status: 401 });
        }
        const body = (await req.json()) as {
          cmd: Array<string>;
          files: Array<{ path: string; contentBase64: string }>;
        };
        receivedShards++;
        const tmp = makeTempDir("cf-mock-shard");
        for (const f of body.files) {
          const abs = Path.join(tmp, f.path);
          Fs.mkdirSync(Path.dirname(abs), { recursive: true });
          Fs.writeFileSync(abs, Buffer.from(f.contentBase64, "base64"));
        }
        const proc = Bun.spawnSync(body.cmd, { cwd: tmp, stdout: "pipe", stderr: "pipe" });
        return Response.json({
          exitCode: proc.exitCode,
          stdout: proc.stdout.toString("utf-8"),
          stderr: proc.stderr.toString("utf-8"),
          durationMs: 12,
          timedOut: false,
        });
      },
    });

    const web = makeWebHandler({
      dataDir,
      maxConcurrency: 4,
      cloudflareSandboxUrl: `http://127.0.0.1:${mockWorker.port}`,
      cloudflareSandboxToken: "cf-secret-123",
    });

    try {
      const health = (await (
        await web.handler(new Request("http://local/health"))
      ).json()) as { cloudflareSandboxConfigured: boolean };
      expect(health.cloudflareSandboxConfigured).toBe(true);

      const up = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "cf-demo",
              files: {
                "test/a.test.ts": `import { test, expect } from "bun:test"; test("a", () => expect(1+1).toBe(2));`,
                "test/b.test.ts": `import { test, expect } from "bun:test"; test("b", () => expect(2+2).toBe(4));`,
              },
            }),
          }),
        )
      ).json()) as { workspaceId: string };

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: up.workspaceId,
              isolation: "cloudflare",
              shards: 2,
              noCache: true,
            }),
          }),
        )
      ).json()) as { ok: boolean; isolation: string; passed: number; shards: Array<unknown> };

      expect(run.ok).toBe(true);
      expect(run.isolation).toBe("cloudflare");
      expect(run.passed).toBe(2);
      expect(run.shards.length).toBe(2);
      expect(receivedShards).toBe(2);
    } finally {
      await web.dispose();
      mockWorker.stop(true);
    }
  });

  test("API bearer auth, workspace list/delete GC, and file-size guard", async () => {
    const dataDir = makeTempDir("testfaf-hardening");
    const web = makeWebHandler({
      dataDir,
      apiToken: "top-secret-token",
      maxInlineFileBytes: 1024,
    });

    try {
      // Public /health succeeds without token
      const h = await web.handler(new Request("http://local/health"));
      expect(h.status).toBe(200);
      expect(((await h.json()) as { authEnabled: boolean }).authEnabled).toBe(true);

      // /v0/* and /mcp reject missing token
      const unauthApi = await web.handler(new Request("http://local/v0/workspaces"));
      expect(unauthApi.status).toBe(401);
      const unauthMcp = await web.handler(
        new Request("http://local/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      expect(unauthMcp.status).toBe(401);

      const authHeaders = {
        authorization: "Bearer top-secret-token",
        "content-type": "application/json",
      };

      // Oversized inline file rejected cleanly with 400
      const tooBig = await web.handler(
        new Request("http://local/v0/upload_test", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ files: { "huge.ts": "x".repeat(2048) } }),
        }),
      );
      expect(tooBig.status).toBe(400);

      // Upload -> list -> delete GC -> verify removed from SQLite & disk
      const up = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ name: "gc-test", files: { "a.test.ts": "export {};" } }),
          }),
        )
      ).json()) as { workspaceId: string };

      const list = (await (
        await web.handler(
          new Request("http://local/v0/workspaces", { headers: authHeaders }),
        )
      ).json()) as { workspaces: Array<{ workspaceId: string }> };
      expect(list.workspaces.map((w) => w.workspaceId)).toEqual([up.workspaceId]);

      const wsDir = Path.join(dataDir, "workspaces", up.workspaceId);
      expect(Fs.existsSync(wsDir)).toBe(true);

      const del = await web.handler(
        new Request(`http://local/v0/workspaces/${up.workspaceId}`, {
          method: "DELETE",
          headers: authHeaders,
        }),
      );
      expect(del.status).toBe(200);
      expect(Fs.existsSync(wsDir)).toBe(false);

      const after = await web.handler(
        new Request(`http://local/v0/workspaces/${up.workspaceId}`, {
          headers: authHeaders,
        }),
      );
      expect(after.status).toBe(404);
    } finally {
      await web.dispose();
    }
  });
});
