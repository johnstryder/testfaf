import type { ParsedTestCounts } from "./detector.ts";

/**
 * Runs `gleam test` in a copy of the revision under `.testfaf/gleam`.
 *
 * - Gleam always compiles into `build/` beside gleam.toml. A revision only links to that folder,
 *   so building in place would write into the user's own `build/`, or an earlier revision's.
 *   Downloaded packages are copied from it, so an uploaded `build/` still works offline.
 * - Files are hardlinks, except manifest.toml, which Gleam rewrites in place.
 * - The target (Erlang or JavaScript) is the one gleam.toml names.
 */
const SCRIPT = `
command -v gleam >/dev/null 2>&1 || { echo "[testfaf] gleam not found: install it to run these tests" >&2; exit 127; }
[ -z "$1" ] || echo "[testfaf] $1" >&2
mkdir -p .testfaf || exit 2
exec 9>.testfaf/gleam.lock
if command -v flock >/dev/null; then flock 9; fi
if [ ! -d .testfaf/gleam ]; then
  new=.testfaf/gleam.new
  rm -rf "$new" && mkdir "$new" || exit 2
  link=-l
  cp -l gleam.toml "$new/" 2>/dev/null || link=
  for entry in * .[!.]*; do
    case "$entry" in build|.git|.testfaf|gleam.toml|manifest.toml) continue ;; esac
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    cp -RPp $link "$entry" "$new/" || exit 2
  done
  [ -n "$link" ] || cp gleam.toml "$new/" || exit 2
  if [ -f manifest.toml ]; then cp manifest.toml "$new/" || exit 2; fi
  if [ -d build/packages ]; then
    mkdir -p "$new/build/packages" && cp -R build/packages/. "$new/build/packages/" || exit 2
  fi
  mv "$new" .testfaf/gleam || exit 2
fi
exec 9>&-
cd .testfaf/gleam && exec gleam test`;

/** `partial`: the caller asked for some tests only, by name or by file. */
export const gleamCommand = (partial: boolean): ReadonlyArray<string> => [
  "sh",
  "-c",
  SCRIPT.trim(),
  "sh",
  // `gleam test` runs the project's own test program, and gleeunit's takes no arguments.
  partial ? "gleam test cannot pick tests by name or file, so all of them run." : "",
];

/** gleeunit and startest print "No tests found!" and "Tests:  (0)" on stdout, unitest warns on stderr. */
const NO_TESTS = /^(?:No tests found!|\s*Tests:\s+\(0\)|Warning: no tests found in .*)$/m;

/** Counts from the summary of gleeunit, unitest or startest; `null` when none was printed. */
export const gleamCounts = (output: string): ParsedTestCounts | null => {
  // gleeunit and unitest: "3 passed, no failures", "2 passed, 1 failure, 1 skipped". Tests can
  // print such a line too; the summary comes after them.
  const line = [...output.matchAll(/^(\d+) passed, (?:no|(\d+)) failures?(?:, (\d+) skipped)?$/gm)].at(-1);
  if (line) return { passed: Number(line[1]), failed: Number(line[2] ?? 0), skipped: Number(line[3] ?? 0) };
  // startest: "     Tests: 2 passed | 1 skipped | 1 failed (4)"
  const tests = [...output.matchAll(/^\s*Tests: (\d+ .*)\(\d+\)$/gm)].at(-1)?.[1];
  if (tests) {
    const count = (word: string) => Number(tests.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
    return { passed: count("passed"), failed: count("failed"), skipped: count("skipped") };
  }
  return NO_TESTS.test(output) ? { passed: 0, failed: 0, skipped: 0 } : null;
};

/** The suite is empty. gleeunit then exits with 1 on JavaScript, but 0 on Erlang. */
export const gleamFoundNoTests = (output: string): boolean => {
  const counts = gleamCounts(output);
  return counts !== null && counts.passed + counts.failed + counts.skipped === 0;
};
