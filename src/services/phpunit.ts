/**
 * PHPUnit. Before 10.4 it runs only the first file it is given, and still succeeds.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { optionValue } from "./args.ts";

/** Whether the project's own PHPUnit is known to run every file it is given. */
const takesManyFiles = (rootDir: string): boolean => {
  try {
    const installed = JSON.parse(Fs.readFileSync(Path.join(rootDir, "vendor/composer/installed.json"), "utf-8"));
    // Composer 1 wrote the list itself.
    const packages: Array<{ name?: string; version?: string }> = installed.packages ?? installed;
    const version = /^v?(\d+)\.(\d+)\./.exec(packages.find((p) => p.name === "phpunit/phpunit")?.version ?? "");
    return version !== null && (Number(version[1]) > 10 || (version[1] === "10" && Number(version[2]) >= 4));
  } catch {
    return false;
  }
};

/**
 * Up to PHPUnit 9, a class with a `suite()` method says what to run, and further arguments are
 * ignored. This one adds the files named after it, so they run in one process and load as they do
 * from the suites in phpunit.xml: an abstract `BaseTest.php` is passed over, where
 * `phpunit BaseTest.php` fails.
 */
const SUITE = `<?php
class TestfafShard {
  public static function suite() {
    $class = class_exists('PHPUnit\\\\Framework\\\\TestSuite') ? 'PHPUnit\\\\Framework\\\\TestSuite' : 'PHPUnit_Framework_TestSuite';
    $suite = new $class('testfaf shard');
    $args = $_SERVER['argv'];
    foreach (array_slice($args, array_search('TestfafShard.php', array_map('basename', $args)) + 1) as $file) {
      $suite->addTestFile(dirname(__DIR__) . '/' . $file);
    }
    return $suite;
  }
}`;

/**
 * Asks PHPUnit for its version, and has every file run once. PHPUnit 10 dropped `suite()`, so
 * 10.0 to 10.3 start once per file. Shards share the suite file, so it is moved into place whole.
 */
const EVERY_FILE = `bin=$1 filter=$2; shift 2
command -v "$bin" >/dev/null 2>&1 || { echo "[testfaf] $bin not found: install it to run these tests" >&2; exit 127; }
case $("$bin" --version 2>/dev/null) in
*"PHPUnit "[1-9].*)
  mkdir -p .testfaf && new=$(mktemp "$PWD/.testfaf/phpunit.XXXXXX") || exit 2
  cat > "$new" <<'PHP'
${SUITE}
PHP
  mv -f "$new" .testfaf/TestfafShard.php || exit 2
  set -- "$PWD/.testfaf/TestfafShard.php" "$@";;
*"PHPUnit 10."[0-3][!0-9]*)
  code=0
  for f; do "$bin" \${filter:+--filter "$filter"} "$f" || code=$?; done
  exit $code;;
esac
exec "$bin" \${filter:+--filter "$filter"} "$@"`;

export const phpunitCommand = (rootDir: string, files: ReadonlyArray<string>, filter?: string): Array<string> => {
  const local = Path.join(rootDir, "vendor/bin/phpunit");
  const own = Fs.existsSync(local);
  const bin = own ? local : "phpunit";
  const options = filter ? optionValue("--filter", "--filter", filter) : [];
  if (files.length === 0 || (own && takesManyFiles(rootDir))) {
    return [bin, ...files, ...options];
  }
  const script = options.length === 1 ? EVERY_FILE.replaceAll('${filter:+--filter "$filter"}', '"--filter=$filter"') : EVERY_FILE;
  return ["sh", "-c", script, "sh", bin, filter ?? "", ...files];
};

const SUMMARY = /^(?:OK \((\d+) tests?, \d+ assertions?\)|Tests: (\d+), Assertions: \d+(.*)\.)\s*$/gm;
const NO_TESTS = /^No tests executed!\s*$/m;

/**
 * A filter that matches nothing in the shard's files: PHPUnit 12+ then exits with 1, as do earlier
 * ones with failOnEmptyTestSuite. A file that could not be loaded also ends this way, but is listed.
 */
export const phpunitMatchedNothing = (output: string, exitCode: number): boolean =>
  exitCode === 1 &&
  NO_TESTS.test(output) &&
  output.match(SUMMARY) === null &&
  !/^There (?:was|were) \d+ .*(?:error|warning)s?:\s*$/m.test(output);

/** Counts from PHPUnit's summaries, one for each time it was started, or null when it printed none. */
export const parsePhpunitCounts = (
  output: string,
  exitCode: number,
): { readonly passed: number; readonly failed: number; readonly skipped: number } | null => {
  const summaries = [...output.matchAll(SUMMARY)];
  if (summaries.length === 0 && !NO_TESTS.test(output)) return null;
  let total = 0;
  let failed = 0;
  let skipped = 0;
  for (const [, ok, tests, issues = ""] of summaries) {
    const sum = (words: string) =>
      [...issues.matchAll(new RegExp(`, (?:${words}): (\\d+)`, "g"))].reduce((n, m) => n + Number(m[1]), 0);
    total += Number(ok ?? tests);
    failed += sum("Errors|Failures");
    skipped += sum("Skipped|Incomplete");
  }
  return { passed: Math.max(0, total - failed - skipped), failed: failed || (exitCode === 0 ? 0 : 1), skipped };
};
