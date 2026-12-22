/**
 * Lean 4 projects, built with Lake. Lean has no test runner of its own:
 *
 * - When the lakefile names a test driver, `lake test` runs it once: the driver decides what runs.
 * - Otherwise each test file is checked with `lake lean`, which builds its imports first. A false
 *   `#guard`, a wrong `#guard_msgs` or a broken proof is an error, and so fails the file. Checking
 *   a file does not run its `main`, so a file that has one is then run too.
 *
 * A file that uses `sorry` counts as skipped. Lean only warns about it, but nothing was proved.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import type { ParsedTestCounts } from "./detector.ts";

/** In the order Lake looks for them. */
const LAKEFILES = ["lakefile.lean", "lakefile.toml"];
const isLakefile = (rel: string): boolean => LAKEFILES.includes(Path.posix.basename(rel));

const read = (path: string): string => {
  try {
    return Fs.readFileSync(path, "utf-8");
  } catch {
    return "";
  }
};

/** Block comments nest, and no comment starts inside a string. */
const stripComments = (src: string): string => {
  let out = "";
  let depth = 0;
  let at = 0;
  while (at < src.length) {
    const next = depth > 0 ? /\/-|-\//g : /\/-|--[^\n]*|"(?:\\[\s\S]|[^"\\])*"/g;
    next.lastIndex = at;
    const m = next.exec(src);
    if (depth === 0) out += src.slice(at, m?.index);
    if (!m) break;
    at = next.lastIndex;
    if (m[0] === "/-") depth++;
    else if (m[0] === "-/") depth--;
    else if (m[0].startsWith('"')) out += m[0];
  }
  return out;
};

/** The modules a file imports, and whether anything comes after them. Takes code without comments. */
const header = (code: string): { readonly imports: Array<string>; readonly rest: string } => {
  const imports: Array<string> = [];
  let rest = code.trimStart();
  for (;;) {
    const m = /^(?:module|prelude|(?:(?:public|private|meta)\s+)*import\s+(?:all\s+)?(\S+))(?=\s|$)/.exec(rest);
    if (!m) return { imports, rest };
    if (m[1]) imports.push(m[1]);
    rest = rest.slice(m[0].length).trimStart();
  }
};

export const isLeanTestFile = (rel: string): boolean =>
  rel.endsWith(".lean") &&
  !isLakefile(rel) &&
  (/(?:^|\/)(?:tests?|\w*Tests?)\//.test(rel) || /(?:^|\/)(?:tests?|\w*Tests?|test_\w+|\w+_tests?)\.lean$/.test(rel));

/** The lakefile, when it names a test driver. */
const testDriver = (rootDir: string): string | undefined => {
  const name = LAKEFILES.find((f) => Fs.existsSync(Path.join(rootDir, f)));
  if (name === undefined) return undefined;
  const text = read(Path.join(rootDir, name));
  if (name === "lakefile.lean") {
    return /\btestDriver\s*:=|@\[[^\]]*\btest_driver\b/.test(stripComments(text)) ? name : undefined;
  }
  try {
    // A key of the package. Lake ignores one in a library's or executable's table.
    return (Bun.TOML.parse(text) as { testDriver?: unknown }).testDriver ? name : undefined;
  } catch {
    return undefined;
  }
};

/** The Lean suite of a project with a lakefile in the top folder, else null. */
export const leanSuite = (rootDir: string, allFiles: ReadonlyArray<string>) => {
  if (!LAKEFILES.some((f) => allFiles.includes(f))) return null;
  // A folder with a lakefile of its own is another project.
  const nested = allFiles.filter((f) => isLakefile(f) && f.includes("/")).map((f) => `${Path.posix.dirname(f)}/`);
  const found = allFiles.filter((f) => isLeanTestFile(f) && !nested.some((dir) => f.startsWith(dir)));
  const isTest = (module: string) => {
    const path = `${module.replace(/[«»]/g, "").replaceAll(".", "/")}.lean`;
    return found.some((f) => f === path || f.endsWith(`/${path}`));
  };
  // `Tests.lean` often only imports the files in `Tests/`, which are run themselves.
  const tests = found.filter((f) => {
    const { imports, rest } = header(stripComments(read(Path.join(rootDir, f))));
    return rest !== "" || imports.length === 0 || !imports.every(isTest);
  });
  const driver = testDriver(rootDir);
  return {
    // A driver can have its tests anywhere; the lakefile then stands for them.
    testFiles: tests.length === 0 && driver !== undefined ? [driver] : tests,
    ...(driver !== undefined ? { supportsSharding: false, commandPreview: "lake test" } : {}),
    reason: driver !== undefined ? `Found a test driver in ${driver}` : "Found a lakefile",
  };
};

/**
 * Linked packages (see `cloneDirFast`) that are not at the version in `lake-manifest.json`. Lake
 * would check the right one out through the link, in the folder the project was uploaded from.
 */
const outdatedPackages = (rootDir: string): Array<string> => {
  const dir = Path.join(rootDir, ".lake", "packages");
  let links: Array<string>;
  const wanted = new Map<string, unknown>();
  try {
    links = Fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return [];
  }
  try {
    const manifest = JSON.parse(read(Path.join(rootDir, "lake-manifest.json"))) as {
      packages?: Array<{ name?: string; rev?: string }>;
    };
    for (const p of manifest.packages ?? []) wanted.set(String(p.name).replace(/[«»]/g, ""), p.rev);
  } catch {
    // No manifest: Lake picks the versions again.
  }
  return links.filter((name) => {
    const head = read(Path.join(dir, name, ".git", "HEAD")).trim();
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    const rev = ref !== undefined ? read(Path.join(dir, name, ".git", ref)).trim() : head;
    return rev !== wanted.get(name);
  });
};

const MARK = "[testfaf] lean";

/**
 * Arguments: the outdated packages and the shard's imports, one per line, then its files, each
 * with "check:" or "run:" (it has a `main`) in front.
 *
 * - Shards of a revision share its `.lake`, and Lake has no lock. So one shard at a time first
 *   builds its imports, through a file that has them all; `--deps` stops before checking it.
 *   Without `flock` (macOS) they build at the same time. What fails here fails again below.
 * - Only the results go to stdout. What Lean prints goes to stderr, so it is never read as one.
 */
const CHECK = `
command -v lake >/dev/null 2>&1 || { echo "[testfaf] lake not found: install it to run these tests" >&2; exit 127; }
mkdir -p .testfaf && own=$(mktemp -d .testfaf/lean-XXXXXX) || exit 2
trap 'rm -rf "$own"' EXIT
prepare() {
  printf '%s\\n' "$1" | while IFS= read -r name; do
    [ -z "$name" ] || [ ! -L ".lake/packages/$name" ] || rm ".lake/packages/$name"
  done
  printf '%s\\n' "$2" >"$own/Imports.lean"
  lake lean "$own/Imports.lean" -- --deps >/dev/null 2>&1 </dev/null 9>&-
}
if command -v flock >/dev/null; then
  exec 9>.testfaf/lean.lock
  flock 9
  prepare "$1" "$2"
  exec 9>&-
else
  prepare "$1" "$2"
fi
shift 2
passed=0 failed=0 skipped=0
for arg in "$@"; do
  file=\${arg#*:}
  echo "${MARK}: $file" >&2
  lake lean "$file" >"$own/out" 2>&1 </dev/null
  code=$?
  cat "$own/out" >&2
  result=PASS
  # Not a sorry in an import: Lake words those differently.
  if grep -F "$file:" "$own/out" | grep -q ': warning: declaration uses .sorry'; then result=SKIP; fi
  if [ $code = 0 ] && [ "\${arg%%:*}" = run ]; then
    lake env lean --run "$file" >"$own/out" 2>&1 </dev/null
    code=$?
    # A main in a namespace is not the program's.
    if [ $code != 0 ] && grep -q "unknown declaration 'main'" "$own/out"; then code=0; else cat "$own/out" >&2; fi
  fi
  [ $code = 0 ] || result=FAIL
  case $result in
    PASS) passed=$((passed + 1)) ;;
    SKIP) skipped=$((skipped + 1)); echo "[testfaf] $file uses sorry: counted as skipped" >&2 ;;
    FAIL) failed=$((failed + 1)) ;;
  esac
  echo "${MARK} $result $file"
done
echo "${MARK}: $passed passed, $failed failed, $skipped skipped"
[ $failed = 0 ]`.trim();

const DRIVE = `printf '%s\\n' "$1" | while IFS= read -r name; do
  [ ! -L ".lake/packages/$name" ] || rm ".lake/packages/$name"
done
exec lake test`;

const MAIN = /^\s*(?:(?:@\[[^\]]*\]|public|private|protected|partial|unsafe|noncomputable|meta)\s+)*def\s+main(?![\w.'!?])/m;

export const leanCommand = (opts: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  /** False when `files` is only a part the caller picked: those are checked, not the driver run. */
  readonly allFiles: boolean;
  readonly filter: string | undefined;
}): ReadonlyArray<string> => {
  if (opts.filter !== undefined) {
    const message = "[testfaf] lean cannot pick tests by name. Leave out the filter, or name files instead.";
    return ["sh", "-c", `echo "${message}" >&2; exit 2`];
  }
  const outdated = outdatedPackages(opts.rootDir).join("\n");
  if (testDriver(opts.rootDir) !== undefined && (opts.allFiles || opts.files.some(isLakefile))) {
    return outdated === "" ? ["lake", "test"] : ["sh", "-c", DRIVE, "sh", outdated];
  }
  const imports = new Set<string>();
  const args = opts.files
    .filter((f) => !isLakefile(f))
    .map((f) => {
      const code = stripComments(read(Path.join(opts.rootDir, f)));
      for (const module of header(code).imports) imports.add(module);
      return `${MAIN.test(code) ? "run" : "check"}:${f}`;
    });
  return ["sh", "-c", CHECK, "sh", outdated, [...imports].map((m) => `import ${m}`).join("\n"), ...args];
};

/**
 * The checked files, or what a test driver printed: its own "3 passed, 1 failed" if it has one,
 * else each module that did not build is a failure. A driver that passed without counts is one test.
 */
export const parseLean = (stdout: string, stderr: string, exitCode: number): ParsedTestCounts => {
  const own = /^\[testfaf\] lean: (\d+) passed, (\d+) failed, (\d+) skipped$/m.exec(stdout);
  if (own) return { passed: Number(own[1]), failed: Number(own[2]), skipped: Number(own[3]) };
  const output = `${stdout}\n${stderr}`;
  const count = (word: string) => Number(new RegExp(`\\b(\\d+) (?:tests? )?${word}\\b`, "i").exec(output)?.[1] ?? 0);
  const unproved = new Set(
    [...output.matchAll(/^warning: (?:\.\/)*(\S+\.lean):\d+:\d+: declaration uses .sorry/gm)]
      .map((m) => m[1]!)
      .filter(isLeanTestFile),
  );
  const passed = count("passed");
  const failed = count("failed") || new Set(output.match(/(?<=^✖ \[\d+\/\d+\] Building )\S+/gm)).size;
  const skipped = count("skipped") + unproved.size;
  if (exitCode !== 0) return { passed, failed: failed || 1, skipped };
  return { passed: passed || (skipped > unproved.size ? 0 : 1), failed: 0, skipped };
};
