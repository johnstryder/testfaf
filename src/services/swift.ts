import * as Fs from "node:fs";
import * as Path from "node:path";
import { optionValue } from "./args.ts";

const read = (rootDir: string, rel: string): string => {
  try {
    return Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
  } catch {
    return "";
  }
};

/** Swift Testing's `@Test`, or an XCTest method: a class, or an extension of one, with `func test…`. */
const HAS_TESTS = /@(?:Testing\.)?Test\b|\bfunc\s+`?test/;

/** The root package's files with tests: those of a package nested in it are not built with it. */
export const swiftTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> => {
  const nested = allFiles.filter((f) => f.endsWith("/Package.swift")).map((f) => f.slice(0, -"Package.swift".length));
  return allFiles.filter((f) => {
    if (!f.endsWith(".swift") || nested.some((dir) => f.startsWith(dir))) return false;
    const text = read(rootDir, f);
    return HAS_TESTS.test(text) && (/(?:^|\/)Tests\//.test(f) || /^\s*(?:@\w+\s+)*import\s+(?:XCTest|Testing)\b/m.test(text));
  });
};

/**
 * Names that pick a file's tests. Swift Testing puts the file in each test's id
 * (`Module.Suite/name()/File.swift:3:4`). XCTest does not (`Module.Class/testName`), so there
 * it is the classes the file declares or extends.
 */
const namesIn = (rootDir: string, rel: string): { readonly file: string; readonly classes: Array<string> } => ({
  file: Path.posix.basename(rel),
  classes: [
    ...new Set(
      [...read(rootDir, rel).matchAll(/\b(?:class|extension)\s+(?:[\p{L}\p{N}_]+\.)*([\p{L}\p{N}_]+)/gu)]
        .map((m) => m[1]!)
        .filter((name) => !["func", "var", "let", "subscript"].includes(name)),
    ),
  ],
});

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regexes, for `--filter` or `--skip`, that match the tests with these names and no others. */
const patterns = (files: ReadonlySet<string>, classes: ReadonlySet<string>): Array<string> => [
  ...(files.size > 0 ? [`/(?:${[...files].map(escape).join("|")}):[0-9]+:[0-9]+$`] : []),
  ...(classes.size > 0 ? [`^[^/(]*\\.(?:${[...classes].map(escape).join("|")})/test[^/]*$`] : []),
];

/**
 * The `--filter` and `--skip` arguments of one shard. Over the shards of a whole run every test
 * runs exactly once: each name belongs to the first file that has it, and the shard with the
 * suite's first file runs all that no file claims (a test class that only inherits its tests,
 * one made by a macro), by skipping what the others claim.
 */
export const swiftSelection = (opts: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  /** Every test file of the suite, or null when the caller picked `files`. */
  readonly suite: ReadonlyArray<string> | null;
  readonly filter: string | undefined;
}): Array<string> => {
  const own = { files: new Set<string>(), classes: new Set<string>() };
  const other = { files: new Set<string>(), classes: new Set<string>() };
  const mine = new Set(opts.files);
  const suite = opts.suite === null ? opts.files : [...new Set([...opts.suite, ...opts.files])].sort();
  for (const rel of suite) {
    const { file, classes } = namesIn(opts.rootDir, rel);
    const side = mine.has(rel) ? own : other;
    if (!own.files.has(file) && !other.files.has(file)) side.files.add(file);
    for (const c of classes) if (!own.classes.has(c) && !other.classes.has(c)) side.classes.add(c);
  }
  const { filter } = opts;
  if (opts.suite !== null && (suite.length === 0 || mine.has(suite[0]!))) {
    return [
      ...(filter ? optionValue("--filter", "--filter", filter) : []),
      ...patterns(other.files, other.classes).flatMap((p) => ["--skip", p]),
    ];
  }
  // Several `--filter`s are alternatives, so the caller's filter has to go into each one.
  const both = (p: string) => (filter ? `^(?=.*(?:${filter})).*(?:${p})` : p);
  const picked = patterns(own.files, own.classes);
  // No filter would run everything; a shard whose names all belong to others runs nothing.
  return (picked.length > 0 ? picked.map(both) : ["^$"]).flatMap((p) => ["--filter", p]);
};

/**
 * A finished test's line, as an extended regex, by outcome. XCTest: `Test Case 'A.testB' passed (0.0
 * seconds)`; Swift Testing: `✔ Test b() passed after 0.001 seconds.`. Each has its own summary, but
 * XCTest's counts failed assertions and Swift Testing's counts skipped tests as run.
 */
const line = (word: string, after: string) =>
  `Test Case '.*' ${word} \\(|^[^ ]+ +Test (.*[^ ]) ${after}`;
const RESULTS = {
  passed: line("passed", "passed after [0-9.]+ seconds"),
  failed: line("failed", "failed after [0-9.]+ seconds"),
  skipped: line("skipped", "(skipped[.:]|was cancelled after [0-9.]+ seconds)"),
};
/** Lines that look alike but are about the whole run, or one argument of a test. */
const NOT_A_TEST = "^[^ ]+ +Test (run with [0-9]+ tests?|case passing [0-9]+ arguments?) ";

const quote = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

/**
 * Builds the package once per revision, in the revision's own `.testfaf/swift`, then runs the
 * shard's tests. SwiftPM lets one process at a time into a build folder, tests included, so the
 * shards take turns for the build only. Even a build with nothing to do takes seconds, so a shard
 * uses one that started while it was waiting. The counts are taken here, from the whole output, because
 * testfaf keeps only the start of a long one.
 */
const SCRIPT = `
command -v swift >/dev/null 2>&1 || { echo "[testfaf] swift not found: install it to run these tests" >&2; exit 127; }
B="$PWD/.testfaf/swift"
mkdir -p "$B"
T=$(mktemp) || exit 1
exec 9>"$B.lock"
if command -v flock >/dev/null; then flock 9; fi
if ! [ "$B.done" -nt "$T" ]; then
  # SwiftPM rewrites this file in place, and revisions share their files by hardlink.
  if [ -f Package.resolved ]; then cp Package.resolved "$B.resolved" && mv -f "$B.resolved" Package.resolved; fi
  : >"$B.start"
  swift build --build-tests --scratch-path "$B" >"$B.log" 2>&1 9>&-
  echo $? >"$B.code"
  mv "$B.start" "$B.done"
fi
[ "$(cat "$B.code")" = 0 ] || {
  echo "[testfaf] the Swift package does not build:" >&2
  cut -c1-1000 "$B.log" | tail -c 8000 >&2
  exit 2
}
exec 9>&-
{ swift test --skip-build --ignore-lock --scratch-path "$B" "$@"; echo $? >"$T.code"; } | tee "$T"
count() { LC_ALL=C grep -avE ${quote(NOT_A_TEST)} "$T" | LC_ALL=C grep -acE "$1"; }
echo "[testfaf] swift tests: $(count ${quote(RESULTS.passed)}) passed, $(count ${quote(RESULTS.failed)}) failed, $(count ${quote(RESULTS.skipped)}) skipped" >&2
code=$(cat "$T.code"); rm -f "$T" "$T.code"
exit "$code"`;

export const swiftCommand = (selection: ReadonlyArray<string>): Array<string> => ["sh", "-c", SCRIPT.trim(), "sh", ...selection];

/**
 * The counts `swiftCommand` prints last, maybe after a SwiftPM notice on the same line. None at all
 * means the code did not build or the run was cut off.
 */
export const parseSwiftOutput = (output: string, exitCode: number) => {
  const m = [...output.matchAll(/\[testfaf\] swift tests: (\d+) passed, (\d+) failed, (\d+) skipped$/gm)].at(-1);
  return {
    passed: Number(m?.[1] ?? 0),
    failed: Number(m?.[2] ?? 0) || (exitCode === 0 ? 0 : 1),
    skipped: Number(m?.[3] ?? 0),
  };
};
