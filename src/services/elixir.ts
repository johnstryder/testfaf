import type { ParsedTestCounts } from "./detector.ts";

/** `mix test` loads only these from its test folders. */
export const isElixirTestFile = (rel: string): boolean => rel.endsWith("_test.exs");

/** Mix keeps downloaded packages and compiled code in the project; neither holds its tests. */
export const isMixOutput = (rel: string): boolean => /^(?:deps|_build)\//.test(rel);

/** The test files a plain `mix test` in the top folder would run. */
export const elixirSuite = (
  allFiles: ReadonlyArray<string>,
  readFile: (rel: string) => string | null,
): { readonly testFiles: Array<string>; readonly supportsSharding: boolean } => {
  const config = (rel: string) => (readFile(rel) ?? "").replace(/^\s*#.*$/gm, "");
  const inProject = (dir: string) => {
    const list = /\btest_paths:\s*\[([^\]]*)\]/.exec(config(`${dir}mix.exs`))?.[1] ?? "";
    const named = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]!.replace(/^\.\//, "").replace(/\/+$/, ""));
    const paths = named.length > 0 ? named : ["test"];
    return allFiles.filter((f) => isElixirTestFile(f) && paths.some((p) => f.startsWith(`${dir}${p}/`)));
  };
  const appsPath = /\bapps_path:\s*"([^"]+)"/.exec(config("mix.exs"))?.[1]?.replace(/^\.\//, "").replace(/\/+$/, "");
  if (appsPath === undefined) return { testFiles: inProject(""), supportsSharding: true };
  const apps = allFiles.filter(
    (f) => f.startsWith(`${appsPath}/`) && f.endsWith("/mix.exs") && f.split("/").length === appsPath.split("/").length + 2,
  );
  return {
    testFiles: apps.flatMap((f) => inProject(f.slice(0, -"mix.exs".length))).sort(),
    // From the top folder, `mix test` finds the app a file belongs to only under `apps/`.
    supportsSharding: appsPath === "apps",
  };
};

/**
 * Compiles once per revision, then runs the shard's files on a build folder of its own.
 *
 * - The builds live in the revision's own `.testfaf`: the files in `_build` are hardlinks shared
 *   with other revisions. They are as deep as `_build/test`, so relative links still hold.
 * - Shards can't share one: in an umbrella, `mix test` writes the consolidated protocols again
 *   even when nothing changed. Mix leaves compiled packages alone, so those are only linked.
 * - Compiled Hex packages are copied from `_build/test` when their version is the one in `deps`.
 *   The project's own code is not: an upload changes the times Mix finds edited files by.
 * - Without `flock` (macOS) each shard compiles for itself.
 */
const SCRIPT = `
fail() { echo "[testfaf] $1" >&2; exit 2; }
command -v mix >/dev/null 2>&1 || { echo "[testfaf] mix not found: install it to run these tests" >&2; exit 127; }
[ -f mix.exs ] || fail "Elixir tests need a mix.exs in the top folder."
filter=$1; shift
export MIX_ENV=test
build() {
  mkdir -p "$1/lib"
  for dep in deps/*/; do
    name=$(basename "$dep"); built="_build/test/lib/$name"
    [ -d "$built" ] && [ ! -e "$1/lib/$name" ] || continue
    version=$(sed -n 's/^{<<"version">>,<<"\\(.*\\)">>}\\.$/\\1/p' "$dep/hex_metadata.config" 2>/dev/null)
    [ -n "$version" ] && grep -qF "{vsn,\\"$version\\"}" "$built/ebin/$name.app" 2>/dev/null || continue
    rm -rf "$1/copy" && cp -a "$built" "$1/copy" && touch "$1/copy/.mix/"* && mv "$1/copy" "$1/lib/$name"
  done
  MIX_BUILD_PATH="$1" mix compile >"$1.log" 2>&1 </dev/null 9>&- && return
  echo "[testfaf] the Elixir project does not compile:" >&2
  tail -c 8000 "$1.log" >&2
  exit 2
}
mkdir -p .testfaf
own=$(mktemp -d "$PWD/.testfaf/mix-XXXXXX") || exit 2
trap 'rm -rf "$own" "$own.log"' EXIT
if command -v flock >/dev/null; then
  shared="$PWD/.testfaf/mix"
  exec 9>"$shared.lock"
  flock 9
  [ -f "$shared.ok" ] || { build "$shared"; : >"$shared.ok"; }
  exec 9>&-
  mkdir "$own/lib"
  [ ! -d "$shared/consolidated" ] || cp -a "$shared/consolidated" "$own/"
  for app in "$shared"/lib/*; do
    if [ -d "deps/$(basename "$app")" ]; then ln -s "$app" "$own/lib/"; else cp -a "$app" "$own/lib/"; fi
  done
else
  build "$own"
fi
if [ -n "$filter" ]; then
  case "$(elixir --version | sed -n 's/^Elixir \\([0-9]*\\.[0-9]*\\).*/\\1/p')" in
    # Before 1.19 there is no pattern: only a whole name, or a whole describe block.
    1.[0-9]|1.1[0-8]) set -- --only "test:$filter" --only "test:test $filter" --only "describe:$filter" "$@" ;;
    *) set -- "--name-pattern=$filter" "$@" ;;
  esac
fi
MIX_BUILD_PATH="$own" mix test "$@" </dev/null`.trim();

/** `files` empty runs every test. */
export const elixirCommand = (files: ReadonlyArray<string>, filter: string | undefined): ReadonlyArray<string> => [
  "sh",
  "-c",
  SCRIPT,
  "sh",
  filter ?? "",
  ...files,
];

/**
 * The filter matched none of the tests. In an umbrella the message can come from one app while
 * another one fails, so it counts only as the last thing said.
 */
export const mixMatchedNoTests = (output: string, exitCode: number): boolean =>
  exitCode === 1 &&
  /^The --(?:only|name-pattern) option was given to "mix test" but no test was executed\s*$(?![\s\S])/m.test(
    Bun.stripANSI(output),
  );

/**
 * Adds up the summary after each "Finished in …" line; an umbrella has one per app.
 *
 * - From 1.20: "Result: 3/4 passed (1 doctest, 2/3 tests), 2 invalid, 1 skipped, 1 excluded"
 * - Before: "1 doctest, 1 property, 6 tests, 1 failure, 1 excluded, 2 invalid, 1 skipped",
 *   where the total includes them all.
 *
 * Invalid tests did not run because their `setup_all` failed. Excluded ones were left out by tag.
 */
export const parseExUnit = (output: string, exitCode: number): ParsedTestCounts => {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let finished = false;
  for (const line of output.split(/\r?\n/)) {
    if (/^Finished in [\d.]+ seconds/.test(line)) {
      finished = true;
      continue;
    }
    if (!finished) continue;
    const count = (word: string) => Number(new RegExp(`(\\d+) ${word}\\b`).exec(line)?.[1] ?? 0);
    const result = /^Result: (\d+)(?:\/(\d+))? (?:passed|tests)\b/.exec(line);
    if (!result && !/^(?:\d+ [^,]+, )*\d+ failures?(?:, \d+ (?:excluded|invalid|skipped))*$/.test(line)) continue;
    finished = false;
    const notRun = count("skipped") + count("excluded");
    skipped += notRun;
    if (result) {
      const ok = Number(result[1]);
      passed += ok;
      failed += (result[2] !== undefined ? Number(result[2]) - ok : 0) + count("invalid");
    } else {
      const bad = count("failures?") + count("invalid");
      const total = [...line.split(/\d+ failures?/)[0]!.matchAll(/(\d+) /g)].reduce((n, m) => n + Number(m[1]), 0);
      failed += bad;
      passed += Math.max(0, total - bad - notRun);
    }
  }
  // A long output is cut at the end, summary included; then exit code 0 stands for one passed test.
  const cut = /^\.\.\. \[truncated \d+ chars\]$/m.test(output);
  if (exitCode === 0 && cut && passed + failed + skipped === 0) passed = 1;
  return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
};
