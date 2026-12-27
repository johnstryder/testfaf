import * as Fs from "node:fs";
import * as Path from "node:path";
import type { ParsedTestCounts } from "./detector.ts";

/** An `expect` that starts a line: at the top level, or indented inside a type's block or a function. */
const EXPECT = /^[ \t]*expect\b/m;

/**
 * Files more likely to import the others come first (`main.roc`, then apps and scripts, then
 * `Module.roc`), so that most modules are already tested when their turn comes.
 */
const importRank = (rel: string): number => {
  const name = Path.posix.basename(rel);
  return name === "main.roc" ? 0 : /^[A-Z]/.test(name) ? 2 : 1;
};

/** Roc has no test files: tests are `expect`s in any `.roc` file, so only the text can tell. */
export const rocTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> =>
  allFiles
    .filter((rel) => {
      if (!rel.endsWith(".roc")) return false;
      try {
        return EXPECT.test(Fs.readFileSync(Path.join(rootDir, rel), "utf-8"));
      } catch {
        return false;
      }
    })
    .sort((a, b) => importRank(a) - importRank(b));

/**
 * `roc test` takes one file, and also runs the `expect`s of every local module that file imports.
 * A file that an earlier one already covered is passed over. `--verbose` names each test's place.
 */
const SCRIPT = `
command -v roc >/dev/null 2>&1 || { echo "[testfaf] roc not found: install it to run these tests" >&2; exit 127; }
seen=""; status=0
for file do
  case "$seen" in *"
PASS: $file:"*) continue ;; esac
  out="$(roc test --verbose "$file" 2>&1 </dev/null)" || status=1
  printf '%s\\n' "$out"
  seen="$seen
$out"
done
exit $status`;

export const rocCommand = (files: ReadonlyArray<string>, filter: string | undefined): ReadonlyArray<string> =>
  filter
    ? ["sh", "-c", `echo "[testfaf] roc tests have no names, so a filter cannot pick them. Pass files instead." >&2; exit 2`]
    : ["sh", "-c", SCRIPT.trim(), "sh", ...files.map((f) => f.replace(/^(?:\.\/)+(?!-)/, ""))];

/**
 * Counts places, not lines, because a module imported by two files is reported by both runs.
 * An `expect` that does not compile is a failure; it can print several errors, so those come
 * from Roc's own count. `output` has no colors.
 */
export const parseRocOutput = (output: string, exitCode: number): ParsedTestCounts => {
  const places = (re: RegExp) => new Set([...output.matchAll(re)].map((m) => m[1])).size;
  // "PASS: src/Shared.roc:6"
  const passed = places(/^PASS: (.+\.roc:\d+)$/gm);
  // "── ✗ fail ───── src/Shared.roc:3:1"
  const failed = places(/^── ✗ fail ─+ (.+\.roc:\d+:\d+)$/gm);
  // "    1 compiler errors"
  const broken = [...output.matchAll(/^ {4}(\d+) compiler errors$/gm)].reduce((n, m) => n + Number(m[1]), 0);
  return { passed, failed: exitCode === 0 ? 0 : Math.max(1, failed + broken), skipped: 0 };
};
