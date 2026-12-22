/**
 * Minitest, for Rails apps (`bin/rails test`) and plain Ruby projects. test-unit prints the same
 * kind of summary and loads the same way, so its projects run too.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";

/** A Rails app, or an engine tested through the dummy app that `rails plugin new` makes. */
const isRails = (allFiles: ReadonlyArray<string>): boolean =>
  allFiles.some((f) => f === "config/application.rb" || f === "test/dummy/config/application.rb");

/**
 * Rails tests share one test database, and two processes loading fixtures into it break each
 * other. So a Rails suite is one shard: Rails' own `parallelize` gives each worker its own database.
 */
export const minitestSupportsSharding = (allFiles: ReadonlyArray<string>): boolean => !isRails(allFiles);

/** Any Minitest file, Rails system tests included. */
export const isMinitestFile = (rel: string): boolean =>
  /^test\/(?:.*\/)?(?:[^/]*_test|test_[^/]*)\.rb$/.test(rel) && !/(?:^|\/)test_helper\.rb$/.test(rel);

/**
 * What a bare `bin/rails test` or `rake test` runs. Rails takes only `*_test.rb`, and leaves out
 * system tests, which need a browser, and the dummy app.
 */
export const minitestFiles = (allFiles: ReadonlyArray<string>): Array<string> => {
  const files = allFiles.filter(isMinitestFile);
  return isRails(allFiles) ? files.filter((f) => f.endsWith("_test.rb") && !/^test\/(?:system|dummy)\//.test(f)) : files;
};

/** Loads the first N arguments as test files, as rake does, and leaves the rest to Minitest. */
const LOADER = "ARGV.shift(ARGV.shift.to_i).each { |f| require File.expand_path(f) }";

export const minitestCommand = (opts: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  readonly filter?: string;
}): { cmd: Array<string>; env: Record<string, string> } => {
  const has = (rel: string) => Fs.existsSync(Path.join(opts.rootDir, rel));
  // `test "adds two numbers"` defines `test_adds_two_numbers`, so a space also matches "_".
  const name = opts.filter?.replace(/^\/(.*)\/$/, "$1").replace(/ /g, "[ _]");
  const filter = name ? [`--name=/${name}/`] : [];
  // A Spring server would outlive the run and keep serving this revision's code.
  const env = { RAILS_ENV: "test", DISABLE_SPRING: "1" };
  // Through ruby: files uploaded inline are not executable.
  if (has("bin/rails")) return { cmd: ["ruby", "bin/rails", "test", ...opts.files, ...filter], env };

  // Minitest::TestTask loads autorun and puts "." on the load path; its test files may rely on both.
  const rakefile = has("Rakefile") ? Fs.readFileSync(Path.join(opts.rootDir, "Rakefile"), "utf-8") : "";
  const task = /\bMinitest::TestTask\b/.test(rakefile) ? ["-I.", "-rminitest/autorun"] : [];
  const bundle = has("Gemfile") || has("gems.rb") ? ["bundle", "exec"] : [];
  return {
    cmd: [...bundle, "ruby", "-Ilib", "-Itest", ...task, "-e", LOADER, String(opts.files.length), ...opts.files, ...filter],
    env,
  };
};

/** The last summary: a test can print one of its own. test-unit says "tests", pendings and omissions. */
const summary = (output: string): Array<number> | undefined =>
  [
    ...output.matchAll(
      /(\d+) (?:runs|tests), \d+ assertions, (\d+) failures, (\d+) errors, (\d+) (?:skips|pendings)(?:, (\d+) omissions)?/g,
    ),
  ]
    .at(-1)
    ?.slice(1)
    .map((n) => Number(n ?? 0));

/** Minitest exits 1 when the name filter matches nothing in these files. */
export const minitestMatchedNothing = (output: string): boolean =>
  /^Nothing ran for filter: /m.test(output) && summary(output)?.[0] === 0;

export const parseMinitest = (output: string, exitCode: number): { passed: number; failed: number; skipped: number } => {
  // Without a summary nothing ran, even on exit code 0: no file loaded minitest/autorun.
  const [total = 0, failures = 0, errors = 0, skips = 0, omissions = 0] = summary(output) ?? [];
  const failed = failures + errors;
  const skipped = skips + omissions;
  return { passed: Math.max(0, total - failed - skipped), failed: failed || (exitCode === 0 ? 0 : 1), skipped };
};
