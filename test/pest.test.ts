import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive, type RunnerDetectorService } from "../src/services/detector.ts";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) Fs.rmSync(dir, { recursive: true, force: true });
});

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-pest-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), text, { mode: 0o755 });
  }
  return dir;
};

const use = <A>(f: (d: RunnerDetectorService) => A): Promise<A> =>
  Effect.runPromise(RunnerDetector.pipe(Effect.map(f), Effect.provide(RunnerDetectorLive)));

const detect = async (files: Record<string, string>) =>
  Effect.runPromise(await use((d) => d.detect(project(files))));

const composer = JSON.stringify({ "require-dev": { "pestphp/pest": "^4.0", "phpunit/phpunit": "^12.0" } });

describe("pest", () => {
  test("replaces phpunit in a project that uses Pest, PHPUnit classes included", async () => {
    const res = await detect({
      "composer.json": composer,
      "phpunit.xml": "<phpunit/>",
      "tests/Pest.php": "<?php",
      "tests/Unit/AddTest.php": "<?php test('adds', fn () => 1);",
      "tests/Unit/LegacyTest.php": "<?php class LegacyTest extends TestCase {}",
    });
    expect(res.suites.map((s) => s.kind)).toEqual(["pest"]);
    expect(res.supportsSharding).toBe(true);
    expect(res.testFiles).toEqual(["tests/Unit/AddTest.php", "tests/Unit/LegacyTest.php"]);

    const plain = await detect({
      "composer.json": JSON.stringify({ "require-dev": { "phpunit/phpunit": "^12.0" } }),
      "tests/CartTest.php": "",
    });
    expect(plain.suites.map((s) => s.kind)).toEqual(["phpunit"]);
  });

  test("takes its test files from the suites in the PHPUnit config", async () => {
    const files = {
      "composer.json": composer,
      "tests/Unit/AddTest.php": "",
      "tests/Unit/helpers.php": "",
      "tests/Unit/Skip/NopeTest.php": "",
      "tests/Browser/WebTest.php": "",
      "tests/Spec/login.spec.php": "",
      "tests/One.php": "",
      "mod/a/tests/ATest.php": "",
    };
    const xml = `<phpunit><testsuites>
      <!-- <testsuite name="B"><directory>tests/Browser</directory></testsuite> -->
      <testsuite name="U"><directory>./tests/Unit</directory><exclude>./tests/Unit/Skip</exclude></testsuite>
      <testsuite name="M"><directory>mod/*/tests</directory></testsuite>
      <testsuite name="S"><directory suffix=".spec.php">tests/Spec</directory><file>tests/One.php</file></testsuite>
    </testsuites></phpunit>`;
    // The files Pest 5.5.0 itself ran for this config.
    const want = ["mod/a/tests/ATest.php", "tests/One.php", "tests/Spec/login.spec.php", "tests/Unit/AddTest.php"];
    expect((await detect({ ...files, "phpunit.xml": xml })).testFiles).toEqual(want);
    expect((await detect({ ...files, "phpunit.xml.dist": xml })).testFiles).toEqual(want);

    const byName = Object.keys(files).filter((f) => f.endsWith("Test.php")).sort();
    expect((await detect(files)).testFiles).toEqual(byName);
    const stale = "<phpunit><testsuites><testsuite><directory>gone</directory></testsuite></testsuites></phpunit>";
    expect((await detect({ ...files, "phpunit.xml": stale })).testFiles).toEqual(byName);
  });

  test("passes the shard's files and the filter to the project's own binary", async () => {
    const shard = { runner: "pest", files: ["tests/ATest.php", "tests/BTest.php"], shardIndex: 0, shardCount: 2 } as const;
    const rootDir = project({ "vendor/bin/pest": "" });
    expect(await use((d) => d.buildShardCommand({ ...shard, rootDir, filter: "adds two" }).cmd)).toEqual([
      Path.join(rootDir, "vendor/bin/pest"), ...shard.files, "--filter", "adds two",
    ]);
  });

  test.each(["v1.23.1", "v2.0.0", "v2.9.5", "v2.20.0"])("runs Pest %s once per file, since it ignores all files but the first", async (version) => {
    const rootDir = project({
      "vendor/bin/pest": `#!/bin/sh\necho "[$1|$2|$3]"\ncase $1 in *Bad*) exit 2;; esac\n`,
      "vendor/composer/installed.json": JSON.stringify({ packages: [{ name: "pestphp/pest", version }] }),
    });
    const run = async (files: Array<string>, filter?: string) => {
      const { cmd } = await use((d) =>
        d.buildShardCommand({ rootDir, runner: "pest", files, shardIndex: 0, shardCount: 1, ...(filter ? { filter } : {}) }),
      );
      const res = Bun.spawnSync([...cmd], { cwd: rootDir });
      return [res.stdout.toString(), res.exitCode] as const;
    };
    expect(await run(["ATest.php", "BTest.php"], "it's two")).toEqual(["[ATest.php|--filter|it's two]\n[BTest.php|--filter|it's two]\n", 0]);
    // A failure in an earlier file is not hidden by a later pass.
    expect(await run(["BadTest.php", "BTest.php"])).toEqual(["[BadTest.php||]\n[BTest.php||]\n", 2]);
  });

  test.each(["v2.21.0", "v2.36.0", "v3.8.0", "v4.1.0", "v20.1.0"])("gives Pest %s every file at once", async (version) => {
    const rootDir = project({
      "vendor/bin/pest": "",
      "vendor/composer/installed.json": JSON.stringify({ packages: [{ name: "pestphp/pest", version }] }),
    });
    const files = ["ATest.php", "BTest.php"];
    expect(await use((d) => d.buildShardCommand({ rootDir, runner: "pest", files, shardIndex: 0, shardCount: 1 }).cmd)).toEqual([
      Path.join(rootDir, "vendor/bin/pest"), ...files,
    ]);
  });

  test("parses Pest's summary", async () => {
    await use((d) => {
      const parse = (line: string, exitCode = 0) => d.parseOutput("pest", `\n  ${line}\n  Duration: 0.20s\n\n`, "", exitCode);
      expect(parse("Tests:    1 todo, 1 skipped, 7 passed (7 assertions)")).toEqual({ passed: 7, failed: 0, skipped: 2 });
      expect(parse("\x1b[90mTests:\x1b[39m    \x1b[31;1m2 failed\x1b[39;22m, \x1b[32;1m1 passed\x1b[39;22m (2 assertions)", 2)).toEqual({ passed: 1, failed: 2, skipped: 0 });
      expect(parse("Tests:    1 deprecated, 1 warning, 1 risky, 1 incomplete (2 assertions)")).toEqual({ passed: 3, failed: 0, skipped: 1 });
      // --fail-on-risky: the exit code is red though no test is counted as failed.
      expect(parse("Tests:    1 risky (0 assertions)", 1).failed).toBe(1);
      // Pest 1, once per file.
      const twice = "  Tests:  2 failed, 1 passed\n  Time:   0.01s\n\n  Tests:  4 passed\n  Time:   0.01s\n";
      expect(d.parseOutput("pest", twice, "", 2)).toEqual({ passed: 5, failed: 2, skipped: 0 });
      // What a test prints is not a summary.
      expect(d.parseOutput("pest", "Tests: 9 passed\n  Tests:    1 passed (1 assertions)\n  Duration: 0.20s\n", "", 0).passed).toBe(1);
      const none = { passed: 0, failed: 0, skipped: 0 };
      expect(d.parseOutput("pest", "\n   INFO  No tests found.\n\n", "", 0)).toEqual(none);
      expect(d.parseOutput("pest", "  No tests executed! \n\n  Time:   0.01s\n", "", 0)).toEqual(none);
      expect(d.parseOutput("pest", "   ParseError \n\n  syntax error", "", 1)).toEqual({ ...none, failed: 1 });
    });
  });

  test("a filter that matches nothing in a shard is not a failure", () => {
    expect(matchedNoTests("pest", "\n  \x1b[37;44;1m INFO \x1b[39;49;22m No tests found.\n\n", 1)).toBe(true);
    expect(matchedNoTests("pest", "   ParseError \n", 1)).toBe(false);
    expect(matchedNoTests("pest", "   INFO  No tests found.\n  Tests:    1 failed (1 assertions)\n  Duration: 0.1s\n", 1)).toBe(false);
  });
});
