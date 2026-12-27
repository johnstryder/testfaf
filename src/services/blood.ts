/**
 * Blood projects (blood-lang.org), run with `blood test`. One run covers the whole project: a
 * file given to Blood also brings in the tests elsewhere that call its code, so shards by file
 * would run some tests twice.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { optionValue } from "./args.ts";
import type { ParsedTestCounts } from "./detector.ts";

const MANIFESTS = ["workspace.blood", "package.blood"];

/** `test "name"` at the start of a line, after any attributes such as `@skip("reason")`. */
const TEST_BLOCK = /^[ \t]*(?:@\w+(?:\([^)\n]*\))?\s+)*test\s+"/m;

/** Whether `dir` is where Blood keeps its `.blood` build folder. */
export const isBloodRoot = (dir: string): boolean => MANIFESTS.some((name) => Fs.existsSync(Path.join(dir, name)));

/** Tests can sit in any `.blood` file, next to the code they test, so only the text can tell. */
export const bloodTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> =>
  allFiles.filter((rel) => {
    if (!rel.endsWith(".blood")) return false;
    try {
      return TEST_BLOCK.test(Fs.readFileSync(Path.join(rootDir, rel), "utf-8"));
    } catch {
      return false;
    }
  });

/** The build goes in the revision's own `.testfaf`, so it is no part of the snapshot. */
export const bloodCommand = (opts: {
  readonly files: ReadonlyArray<string>;
  readonly allFiles: boolean;
  readonly filter: string | undefined;
}): Array<string> => [
  "blood",
  "--db",
  ".testfaf/blood",
  "test",
  ...(opts.filter ? optionValue("-k", "-k", opts.filter) : []),
  ...(opts.allFiles ? [] : opts.files.map((f) => `./${f.replace(/^(?:\.\/)+/, "")}`)),
];

/** The last line Blood prints: "ok listed=0 picked=4 executed=4 passed=4 failed=0 skipped=1 refused=0". */
const summary = (output: string): Record<string, number> | null => {
  const line = [...output.matchAll(/^(?:ok )?(listed=\d+ picked=\d+ .*\brefused=\d+.*)$/gm)].at(-1)?.[1];
  return line ? Object.fromEntries([...line.matchAll(/(\w+)=(\d+)/g)].map((m) => [m[1]!, Number(m[2])])) : null;
};

/** Blood refuses a run that finds no test, with the same exit code as code that does not compile. */
export const bloodMatchedNothing = (output: string): boolean =>
  summary(output)?.picked === 0 && /^refused .*: no matching tests$/m.test(output);

/** A refused test did not compile or link. It never ran, so it counts as failed. `output` has no colors. */
export const parseBlood = (output: string, exitCode: number): ParsedTestCounts => {
  const { passed = 0, failed = 0, refused = 0, skipped = 0 } = summary(output) ?? {};
  return { passed, failed: failed + refused || (exitCode === 0 ? 0 : 1), skipped };
};
