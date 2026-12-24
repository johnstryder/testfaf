/**
 * What the `gradle` and `maven` runners share: which classes a test file holds, and a shard
 * command that keeps concurrent builds apart and reports how many tests ran.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import type { RunnerKind } from "../schema.ts";

/** A name filter takes the place of the shard's classes here, so it must run in one shard. */
export const filterReplacesFiles = (runner: RunnerKind): boolean => runner === "gradle" || runner === "maven";

const baseName = (rel: string): string => Path.posix.basename(rel).replace(/\.(?:java|kt|scala|groovy)$/, "");

/**
 * The full names of the classes in a test file, or null when its package is unknown. A Kotlin
 * file may hold any number of classes, named unlike the file. Nested ones are listed too: a name
 * that matches no test class is harmless, a missing one would silently skip its tests.
 */
export const jvmClasses = (rootDir: string, rel: string): Array<string> | null => {
  if (!/\.(?:java|kt|groovy)$/.test(rel)) return null;
  let text: string;
  try {
    text = Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
  } catch {
    return null;
  }
  const pkg = text.match(/^\s*package\s+([\w.`]+)/m)?.[1]?.replaceAll("`", "");
  const names = rel.endsWith(".kt")
    ? [...text.matchAll(/(?<!::)\b(?:class|object)[ \t]+(?:`([^`\n]+)`|([\p{L}_][\p{L}\p{N}_]*))/gu)].map((m) => m[1] ?? m[2]!)
    : [];
  return [...new Set(names.length > 0 ? names : [baseName(rel)])].map((n) => (pkg ? `${pkg}.${n}` : n));
};

/**
 * Gradle's `--tests` patterns for these files. Full names, because Kotest reads a leading
 * wildcard as "ends with" (`*CalcSpec` also runs BigCalcSpec) or, in 6.0, fails on it.
 */
export const gradleTestPatterns = (rootDir: string, files: ReadonlyArray<string>): Array<string> =>
  files.flatMap((f) => jvmClasses(rootDir, f) ?? [`*${baseName(f)}`]);

/** Surefire's `-Dtest` patterns for these files, as paths: `com/acme/CalcSpec`. */
export const mavenTestPatterns = (rootDir: string, files: ReadonlyArray<string>): Array<string> =>
  files.flatMap((f) => jvmClasses(rootDir, f)?.map((c) => c.replaceAll(".", "/")) ?? [baseName(f)]);

/**
 * Gradle prints no counts by itself, and fails a module in which `--tests` matches nothing. This
 * prints them (on stderr, so chatty tests can't push them past the output limit), lets such a
 * module pass with 0 tests, and always runs the tests instead of reusing Gradle's own result.
 */
const GRADLE_INIT = `allprojects {
  tasks.withType(Test).configureEach {
    filter.failOnNoMatchingTests = false
    outputs.upToDateWhen { false }
    outputs.doNotCacheIf("testfaf runs the tests") { true }
    afterSuite { suite, result ->
      if (suite.parent == null) System.err.println("[testfaf] passed=" + result.successfulTestCount + " failed=" + result.failedTestCount + " skipped=" + result.skippedTestCount)
    }
  }
}`;

/** Wraps a Gradle or Maven command. Shards that run side by side each build in their own copy. */
export const jvmCommand = (
  runner: "gradle" | "maven",
  cmd: ReadonlyArray<string>,
  shardCount: number,
): Array<string> => {
  const reportGlob =
    runner === "maven" ? "*/target/surefire-reports/TEST-*.xml" : "*/build/test-results/*/TEST-*.xml";
  return [
    "sh",
    "-c",
    [
      `command -v "$1" >/dev/null 2>&1 || { echo "[testfaf] $1 not found: install it to run these tests" >&2; exit 127; }`,
      `t=$(mktemp -d) || exit 1`,
      // Two builds in one folder overwrite each other's classes and test results.
      ...(shardCount > 1 ? [`mkdir "$t/work" && cp -RP . "$t/work" && cd "$t/work" || exit 1`] : []),
      ...(runner === "gradle"
        ? [`cat > "$t/testfaf.gradle" <<'EOF'\n${GRADLE_INIT}\nEOF`, `"$@" --init-script "$t/testfaf.gradle"`]
        : [`"$@"`]),
      `code=$?`,
      `reports=$(find . -type f -path '${reportGlob}' 2>/dev/null | sort)`,
      `if [ -n "$reports" ]; then`,
      `  printf '\\n<?xml version="1.0" encoding="UTF-8"?>\\n<testsuites>\\n'`,
      `  printf '%s\\n' "$reports" | while IFS= read -r r; do sed '1s/^[^<]*<?xml[^>]*?>//' "$r"; printf '\\n'; done`,
      `  printf '</testsuites>\\n'`,
      `fi`,
      `cd / && rm -rf "$t"`,
      `exit $code`,
    ].join("\n"),
    "sh",
    ...cmd,
  ];
};

interface Counts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

/** Counts from a Gradle or Maven run, or null when it printed none. `output` has no colours. */
export const parseJvmCounts = (runner: "gradle" | "maven", output: string, exitCode: number): Counts | null => {
  const failedOr = (n: number) => n || (exitCode === 0 ? 0 : 1);
  const sum = (rows: ReadonlyArray<RegExpMatchArray>, i: number) => rows.reduce((n, m) => n + Number(m[i]), 0);

  if (runner === "gradle") {
    // One line per test task, so one per module.
    const own = [...output.matchAll(/^\[testfaf\] passed=(\d+) failed=(\d+) skipped=(\d+)$/gm)];
    if (own.length > 0) return { passed: sum(own, 1), failed: failedOr(sum(own, 2)), skipped: sum(own, 3) };
    // Test lines only: "> Task :x SKIPPED" is a task, and "BUILD FAILED" is the build.
    const count = (word: string) => output.match(new RegExp(`^(?!> Task ).+ > .+ ${word}$`, "gm"))?.length ?? 0;
    const counts = { passed: count("PASSED"), failed: count("FAILED"), skipped: count("SKIPPED") };
    return counts.passed || counts.failed || counts.skipped ? { ...counts, failed: failedOr(counts.failed) } : null;
  }

  // Each class has a line ending in its time; each module then has a total, which does not.
  const totals = [
    ...output.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)(?:,\s*Flakes:\s*\d+)?[ \t]*\r?$/gm),
  ];
  if (totals.length > 0) {
    const failed = sum(totals, 2) + sum(totals, 3);
    const skipped = sum(totals, 4);
    return { passed: Math.max(0, sum(totals, 1) - failed - skipped), failed: failedOr(failed), skipped };
  }
  // Surefire says nothing when no class matches.
  return exitCode === 0 && /BUILD SUCCESS/.test(output) ? { passed: 0, failed: 0, skipped: 0 } : null;
};
