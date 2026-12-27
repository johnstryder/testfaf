/**
 * Keeps names and filters from being read as options of the test runner.
 */
import * as Path from "node:path";
import type { RunnerKind } from "../schema.ts";

/** Why a caller may not name `file` in a run, or undefined when it may. */
export const badFile = (file: string): string | undefined => {
  if (file === "") return "a file name is empty";
  if (file.includes("\0")) return "a file name has a NUL character";
  if (file.startsWith("-")) return `"${file}" starts with "-", so the runner would read it as an option`;
  const path = Path.posix.normalize(file.replace(/\\/g, "/"));
  if (path.startsWith("/") || path === ".." || path.startsWith("../")) {
    return `"${file}" is not a relative path inside the workspace`;
  }
  return undefined;
};

/** Runners given the files as arguments. The others get class names, or compare the paths first. */
const TAKES_FILES = new Set<RunnerKind>([
  "bun", "vitest", "playwright", "jest", "pytest", "rspec", "minitest",
  "phpunit", "pest", "deno", "exunit", "dart-test", "flutter-test", "zig-test",
  "go-test", "roc-test",
]);

/** `files` as arguments: a test file found in the project can be called `-a.test.ts`. */
export const fileArgs = (runner: RunnerKind, files: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (!TAKES_FILES.has(runner)) return files;
  // pytest reads more arguments from the file named in "@file".
  const special = runner === "pytest" ? /^[-@]/ : /^-/;
  return files.map((f) => (special.test(f) ? `./${f}` : f));
};

/**
 * An option with the caller's text as its value. Many parsers read a value such as "--config=x"
 * as an option of its own, so text that starts like one is joined on with "=".
 */
export const optionValue = (short: string, long: string, value: string): Array<string> =>
  /^[-@]/.test(value) ? [`${long}=${value}`] : [short, value];

/** A filter that is a bare argument of cargo. The second "--" ends the test program's own options. */
export const cargoFilter = (filter: string): Array<string> => (filter.startsWith("-") ? ["--", "--", filter] : [filter]);
