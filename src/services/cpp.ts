const shellQuote = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

/**
 * Builds the project from the files that are there, then runs its tests.
 *
 * - The build lives in the revision's own `.testfaf/build`. A `build/` folder from the user
 *   belongs to other sources, so only its settings are reused, with the paths moved.
 * - One build per revision: the lock keeps two runs of the same revision apart.
 * - A run in which no test was found fails. ctest and GoogleTest would call it a success.
 */
const script = (jobs: number, test: string) => `
fail() { echo "[testfaf] $1" >&2; exit 2; }
[ -f CMakeLists.txt ] || fail "C++ tests need a CMakeLists.txt in the top folder, so they can be rebuilt after an edit."
command -v cmake >/dev/null || fail "cmake is not installed."
B="$PWD/.testfaf/build"
mkdir -p "$B"
exec 9>"$B.lock"
if command -v flock >/dev/null; then flock 9; fi
if [ -f build/CMakeCache.txt ] && [ ! -f "$B/CMakeCache.txt" ]; then
  setting() { sed -n "s/^$1:INTERNAL=//p" build/CMakeCache.txt; }
  OLD="$(setting CMAKE_HOME_DIRECTORY)" OLD_BUILD="$(setting CMAKE_CACHEFILE_DIR)" NEW="$PWD" NEW_BUILD="$B" awk '
    BEGIN { old = ENVIRON["OLD"]; build = ENVIRON["OLD_BUILD"] }
    function whole(rest, path) { return path != "" && index(rest, path) == 1 && substr(rest, length(path) + 1, 1) !~ /[A-Za-z0-9_.-]/ }
    {
      rest = $0; out = ""
      while (old != "" && (i = index(rest, old))) {
        out = out substr(rest, 1, i - 1); rest = substr(rest, i)
        if (whole(rest, build)) { out = out ENVIRON["NEW_BUILD"]; rest = substr(rest, length(build) + 1) }
        else if (whole(rest, old)) { out = out ENVIRON["NEW"]; rest = substr(rest, length(old) + 1) }
        else { out = out old; rest = substr(rest, length(old) + 1) }
      }
      print out rest
    }' build/CMakeCache.txt > "$B/CMakeCache.tmp" && mv "$B/CMakeCache.tmp" "$B/CMakeCache.txt"
fi
{ cmake -S . -B "$B" && cmake --build "$B" --parallel ${jobs}; } >"$B.log" 2>&1 9>&- || {
  echo "[testfaf] the C++ code does not build:" >&2
  tail -c 8000 "$B.log" >&2
  exit 2
}
exec 9>&-
${test}`;

const CTEST = (jobs: number, filter: string | undefined) => `cd "$B" || exit 2
exec ctest --output-on-failure --no-tests=error -j ${jobs}${filter ? ` -R ${shellQuote(filter)}` : ""}`;

const GTEST = (filter: string | undefined) => `F=${shellQuote(`--gtest_filter=${filter ?? "*"}`)}
found=0; status=0
while IFS= read -r program; do
  # Only programs built with GoogleTest are started. One that dies before it can list its
  # tests (a crash at start-up, a missing library) fails the run instead of being passed over.
  grep -qa gtest "$program" || continue
  if ! tests="$("$program" "$F" --gtest_list_tests 2>&1 </dev/null)"; then
    echo "[testfaf] $program stopped before it could list its tests:" >&2
    printf '%s\n' "$tests" | tail -c 4000 >&2
    found=1; status=1; continue
  fi
  [ -n "$tests" ] || continue
  found=1
  "$program" "$F" </dev/null || status=1
done <<PROGRAMS
$(find "$B" -name CMakeFiles -prune -o -name _deps -prune -o -type f -perm -u+x ! -name "*.so*" ! -name "*.dylib" ! -name "*.sh" -print | sort)
PROGRAMS
[ $found = 1 ] || fail "no GoogleTest tests were found."
exit $status`;

/** `filter` picks tests by name; without it, all of them run. */
export const cppCommand = (opts: {
  readonly runner: "ctest" | "gtest";
  readonly filter: string | undefined;
  readonly jobs: number;
}): ReadonlyArray<string> => {
  const jobs = Math.max(1, Math.floor(opts.jobs));
  return ["sh", "-c", script(jobs, opts.runner === "ctest" ? CTEST(jobs, opts.filter) : GTEST(opts.filter)).trim()];
};
