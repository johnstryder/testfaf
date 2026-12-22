import * as Fs from "node:fs";
import * as Path from "node:path";

export type DartRunner = "dart-test" | "flutter-test";

const read = (path: string): string => {
  try {
    return Fs.readFileSync(path, "utf-8");
  } catch {
    return "";
  }
};

/** Which tool tests the package in `rootDir`: one that depends on the Flutter SDK needs `flutter test`. */
export const dartRunnerFor = (rootDir: string): DartRunner =>
  /^[^#\n]*\bsdk:\s*["']?flutter\b/m.test(read(Path.join(rootDir, "pubspec.yaml"))) ? "flutter-test" : "dart-test";

const strings = (value: unknown): Array<string> => (Array.isArray(value) ? value.map(String) : []);

/**
 * The files a bare `dart test` or `flutter test` runs: `test/**\/*_test.dart`. `dart test` also
 * reads `paths` and `filename` from dart_test.yaml, `flutter test` does not. Folders that
 * `walkFiles` skips, such as `build` and `fixtures`, do count here.
 */
export const dartTestFiles = (rootDir: string, runner: DartRunner): Array<string> => {
  let config: { paths?: unknown; filename?: unknown } = {};
  if (runner === "dart-test") {
    try {
      config = (Bun.YAML.parse(read(Path.join(rootDir, "dart_test.yaml"))) as typeof config | null) ?? {};
    } catch {
      // `dart test` reports the mistake itself.
    }
  }
  const named = new Bun.Glob(typeof config.filename === "string" ? config.filename : "*_test.dart");
  const paths = strings(config.paths);
  const found = new Set<string>();
  for (const raw of paths.length > 0 ? paths : ["test"]) {
    const path = Path.posix.normalize(raw).replace(/\/$/, "");
    const abs = Path.join(rootDir, path);
    if (Path.isAbsolute(path) || path.startsWith("..") || !Fs.existsSync(abs)) continue;
    if (Fs.statSync(abs).isFile()) {
      found.add(path);
      continue;
    }
    for (const file of new Bun.Glob("**/*.dart").scanSync({ cwd: abs, dot: true })) {
      if (named.match(Path.posix.basename(file))) found.add(Path.posix.join(path, file));
    }
  }
  return [...found].sort();
};

/**
 * Resolves the packages once per revision, then runs the tests.
 *
 * - `pub get` writes into files the revision shares with its parent through hardlinks, so the
 *   revision first gets its own copies. The lock keeps its shards from doing this at once.
 * - Flutter puts its test assets in `build`, and trusts file times to see if they are current.
 *   `build` can be a link to another revision's or the user's, so the revision starts its own.
 * - Only the start of a long output is kept (backend.ts), and the summary is the last line. So
 *   stderr repeats it, and the failures too when the output is long.
 */
const SCRIPT = `
tool="$1"
command -v "$tool" >/dev/null 2>&1 || { echo "[testfaf] $tool not found: install it to run these tests" >&2; exit 127; }
mkdir -p .testfaf
exec 9>.testfaf/pub.lock
if command -v flock >/dev/null; then flock 9; fi
if [ ! -f .testfaf/pub.done ]; then
  for f in .dart_tool pubspec.lock .flutter-plugins-dependencies; do
    [ -e "$f" ] || continue
    rm -rf ".testfaf/own" && cp -pR "$f" .testfaf/own && rm -rf "$f" && mv .testfaf/own "$f" || exit 2
  done
  if [ "$tool" = flutter ]; then rm -rf build; fi
  "$tool" pub get >.testfaf/pub.log 2>&1 9>&- || {
    echo "[testfaf] $tool pub get failed:" >&2
    tail -c 8000 .testfaf/pub.log >&2
    exit 2
  }
  : >.testfaf/pub.done
fi
exec 9>&-
out=$(mktemp -d) || exit 2
{ "$@"; echo $? >"$out/code"; } | tee "$out/log"
if [ "$(wc -c <"$out/log")" -gt 100000 ]; then
  awk '/^[0-9]+:[0-9]+ [+][0-9]/ { failure = /\\[E\\]$/ } failure' "$out/log" | head -c 60000 >&2
fi
grep -E '^([0-9]+:[0-9]+ )?[+][0-9]+.*: (All|Some) .*tests ' "$out/log" | tail -n 1 >&2
code=$(cat "$out/code")
rm -rf "$out"
exit "$code"`.trim();

export const dartCommand = (opts: {
  readonly runner: DartRunner;
  readonly files: ReadonlyArray<string>;
  readonly filter: string | undefined;
  readonly jobs: number;
}): Array<string> => {
  const flutter = opts.runner === "flutter-test";
  return [
    "sh",
    "-c",
    SCRIPT,
    "sh",
    ...(flutter ? ["flutter", "test", "--no-pub"] : ["dart", "test"]),
    "--no-color",
    // The quieter `failures-only` is missing from package:test 1.25 and older.
    "--reporter=expanded",
    // Flutter runs in one shard, so it runs the files side by side itself.
    `--concurrency=${flutter ? Math.max(1, Math.floor(opts.jobs)) : 1}`,
    ...(opts.filter !== undefined ? [`--name=${opts.filter}`] : []),
    ...opts.files,
  ];
};

/** The exit code of package:test, and so of both tools, when no test ran. */
export const DART_NO_TESTS = 79;

/** From the summary, e.g. "+3 ~1 -2: Some tests failed."; null when there is none. */
export const parseDartCounts = (output: string): { passed: number; failed: number; skipped: number } | null => {
  const last = [
    ...output.matchAll(
      /^(?:\d+:\d+ )?\+(\d+)(?: ~(\d+))?(?: -(\d+))?: (?:All (?:other )?tests (?:passed!|skipped\.)|Some tests failed\.)\s*$/gm,
    ),
  ].at(-1);
  return last ? { passed: Number(last[1]), failed: Number(last[3] ?? 0), skipped: Number(last[2] ?? 0) } : null;
};
