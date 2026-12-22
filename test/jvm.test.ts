import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";
import { gradleTestPatterns, jvmCommand, mavenTestPatterns, parseJvmCounts } from "../src/services/jvm.ts";

const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-jvm-"));
afterAll(() => Fs.rmSync(root, { recursive: true, force: true }));

const write = (dir: string, rel: string, text: string, mode?: number) => {
  const path = Path.join(dir, rel);
  Fs.mkdirSync(Path.dirname(path), { recursive: true });
  Fs.writeFileSync(path, text, mode ? { mode } : {});
  return rel;
};

const spec = write(
  root,
  "src/test/kotlin/CalcSpec.kt",
  "package com.acme\n\nimport io.kotest.core.spec.style.StringSpec\n\nclass CalcSpec : StringSpec({ })\n",
);
const many = write(
  root,
  "src/test/kotlin/Specs.kt",
  "package com.acme\n\ninternal class Alpha : FunSpec({ })\n@Tags(\"x\") class `Beta spec` : FunSpec({ })\nobject Gamma : FunSpec({ val pair = String::class to 1 })\n",
);
const java = write(root, "src/test/java/com/acme/PayTest.java", "// class Other\npackage com.acme;\nclass PayTest {}\n");
const bare = write(root, "src/test/kotlin/BareSpec.kt", "class BareSpec : FunSpec({ })\n");

describe("gradle and maven (JUnit and Kotest)", () => {
  test("names each class of a file in full, however the file is called", () => {
    // Kotest reads "*CalcSpec" as "ends with CalcSpec", so BigCalcSpec would run twice.
    expect(gradleTestPatterns(root, [spec, many, java, bare])).toEqual([
      "com.acme.CalcSpec",
      "com.acme.Alpha",
      "com.acme.Beta spec",
      "com.acme.Gamma",
      "com.acme.PayTest",
      "BareSpec",
    ]);
    expect(mavenTestPatterns(root, [spec, java])).toEqual(["com/acme/CalcSpec", "com/acme/PayTest"]);
  });

  test("falls back to the file name when the file can't be read", () => {
    expect(gradleTestPatterns(root, ["src/test/java/GoneTest.java"])).toEqual(["*GoneTest"]);
    expect(mavenTestPatterns(root, ["src/test/java/GoneTest.java"])).toEqual(["GoneTest"]);
  });

  test("builds each of several shards in its own copy, and keeps the exit code", () => {
    const project = Path.join(root, "project");
    // Stands in for Gradle: writes into the build folder and prints the init script it was given.
    write(
      project,
      "gradlew",
      '#!/bin/sh\nmkdir build && echo "args=$1 $2 $3"\nfor last; do :; done\ncat "$last"\nexit 3\n',
      0o755,
    );
    const run = (shards: number) => Bun.spawnSync(jvmCommand("gradle", ["./gradlew", "test", "--tests", "A B"], shards), { cwd: project });
    const sharded = run(2);
    expect(sharded.exitCode).toBe(3);
    expect(sharded.stdout.toString()).toContain("args=test --tests A B");
    expect(sharded.stdout.toString()).toContain("failOnNoMatchingTests = false");
    expect(Fs.existsSync(Path.join(project, "build"))).toBe(false);
    run(1);
    expect(Fs.existsSync(Path.join(project, "build"))).toBe(true);
  });

  test("says which tool is missing", () => {
    const r = Bun.spawnSync(jvmCommand("maven", ["no-such-mvn", "test"], 1), { cwd: root });
    expect(r.exitCode).toBe(127);
    expect(r.stderr.toString()).toContain("no-such-mvn not found");
  });

  test("sums Gradle's counts over modules, and never counts tasks", () => {
    const tasks = "> Task :checkKotlinGradlePluginConfigurationErrors SKIPPED\n";
    expect(parseJvmCounts("gradle", `${tasks}[testfaf] passed=2 failed=0 skipped=1\n[testfaf] passed=3 failed=0 skipped=0\n`, 0)).toEqual({
      passed: 5,
      failed: 0,
      skipped: 1,
    });
    expect(parseJvmCounts("gradle", `${tasks}[testfaf] passed=0 failed=0 skipped=0\n`, 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
    // Without our line (a build that never got to its tests, say).
    expect(parseJvmCounts("gradle", `${tasks}> Task :compileTestKotlin FAILED\nBUILD FAILED in 1s\n`, 1)).toBeNull();
    expect(parseJvmCounts("gradle", `${tasks}CalcSpec > adds, PASSED on PASSED\nCalcSpec > outer > is wrong FAILED\n> Task :test FAILED\n`, 1)).toEqual({
      passed: 1,
      failed: 1,
      skipped: 0,
    });
  });

  test("reads Maven's module totals, not the first class", () => {
    const module = (counts: string) =>
      `[INFO] Tests run: 1, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.09 s -- in com.acme.Alpha\n[INFO] Results:\n[WARNING] ${counts}\n`;
    expect(
      parseJvmCounts(
        "maven",
        module("Tests run: 6, Failures: 1, Errors: 1, Skipped: 1") + module("Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Flakes: 1"),
        1,
      ),
    ).toEqual({ passed: 5, failed: 2, skipped: 1 });
    expect(parseJvmCounts("maven", "[INFO] BUILD SUCCESS\n", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
    expect(parseJvmCounts("maven", "[ERROR] COMPILATION ERROR\n[INFO] BUILD FAILURE\n", 1)).toBeNull();
  });
});

test("a name filter runs in one shard: it replaces the shard's classes", async () => {
  const web = makeWebHandler({ dataDir: Path.join(root, "data"), maxConcurrency: 4 });
  const post = async (path: string, body: unknown) =>
    (await web.handler(
      new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    ).then((r) => r.json())) as { workspaceId: string; shards: Array<unknown> };
  try {
    // No JDK needed: the wrapper is missing, so each shard only reports that.
    const files = { "pom.xml": "<project/>", "src/test/java/ATest.java": "class ATest {}", "src/test/java/BTest.java": "class BTest {}" };
    const { workspaceId } = await post("/v0/upload_test", { files, runner: "maven" });
    const shards = async (filter?: string) =>
      (await post("/v0/run_test", { workspaceId, shards: 2, noCache: true, timeoutMs: 5000, ...(filter ? { filter } : {}) })).shards.length;
    expect(await shards()).toBe(2);
    expect(await shards("ATest")).toBe(1);
  } finally {
    await web.dispose();
  }
}, 30_000);
