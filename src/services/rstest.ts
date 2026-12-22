/**
 * Rstest (https://rstest.rs), the npm package `@rstest/core`. Not the Rust crate `rstest`,
 * whose tests cargo runs.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";

/** The config files rstest looks for, in the project's root. */
export const RSTEST_CONFIG = /^rstest\.config\.[cm]?[jt]s$/;

/** Rstest's default `include`. Unlike jest it does not collect everything under `__tests__`. */
export const isRstestTestFile = (rel: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);

/**
 * Whether the project's rstest can be told to run exactly one file. Before 0.12 a path also
 * matches every longer path that contains it (`src/a.test.ts` runs `lib/src/a.test.ts` too), so
 * two shards could run the same tests. A version that cannot be read counts as current.
 */
export const rstestMatchesExactly = (rootDir: string): boolean => {
  try {
    const path = Path.join(rootDir, "node_modules", "@rstest", "core", "package.json");
    const [major, minor] = (JSON.parse(Fs.readFileSync(path, "utf-8")) as { version: string }).version.split(".").map(Number);
    return !(major === 0 && minor! < 12);
  } catch {
    return true;
  }
};

/** Arguments after the `rstest` program itself. */
export const rstestArgs = (rootDir: string, files: ReadonlyArray<string>, filter?: string): Array<string> => [
  "run",
  // Quotes that reach rstest make it match the whole path.
  ...(rstestMatchesExactly(rootDir) ? files.map((f) => `"${f}"`) : files),
  "--pool.maxWorkers=1",
  // Named, since rstest prints a Markdown report instead when it thinks an agent is reading. The
  // JUnit report goes to stdout (no flag sets a path), and comes last because it is named last.
  "--reporter=default",
  "--reporter=junit",
  ...(filter ? ["-t", filter] : []),
];

/** Counts from the summary: "      Tests 1 failed | 2 passed | 1 skipped | 1 todo (5)", or "Tests no tests". */
export const parseRstestCounts = (output: string, exitCode: number) => {
  // The last such line is the summary; tests can print lines that look alike.
  const line = [...output.matchAll(/^\s*Tests (no tests|\d+ (?:failed|passed|skipped|todo)\b.*)$/gm)].at(-1)?.[1] ?? "";
  const count = (word: string) => Number(line.match(new RegExp(`(\\d+) ${word}\\b`))?.[1] ?? 0);
  return {
    passed: count("passed"),
    // A file that fails to load is not in the counts, only in the exit code.
    failed: count("failed") || (exitCode === 0 ? 0 : 1),
    skipped: count("skipped") + count("todo"),
  };
};
