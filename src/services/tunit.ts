import * as Fs from "node:fs";
import * as Path from "node:path";

/** `TUnit` or its engine makes a project a test program. `TUnit.Core` alone is for shared helpers. */
const REFERENCE = /<PackageReference\s[^>]*\bInclude\s*=\s*["']TUnit(?:\.Engine)?["']/i;
const SHARED_PROPS = /(?:^|\/)Directory\.Build\.(?:props|targets)$/;
/** [Test], [Test, Skip("…")], [Category("x"), Test], [InheritsTests], [TUnit.Core.Test] */
const TEST_ATTRIBUTE = /[[,]\s*(?:TUnit\.Core\.)?(?:Test|InheritsTests)(?:Attribute)?\s*[\](,]/;

const read = (rootDir: string, rel: string): string => {
  try {
    return Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
  } catch {
    return "";
  }
};
const readXml = (rootDir: string, rel: string): string => read(rootDir, rel).replace(/<!--[\s\S]*?-->/g, "");
const inDir = (rel: string, dir: string): boolean => dir === "." || rel.startsWith(`${dir}/`);

export interface TUnitSuite {
  /** The .csproj files of the test programs. */
  readonly projects: ReadonlyArray<string>;
  /** Their .cs files that declare tests. */
  readonly testFiles: ReadonlyArray<string>;
  /** Whether `rel` lies in one of those projects, rather than in another one of the solution. */
  readonly owns: (rel: string) => boolean;
  /** The project `rel` belongs to, of any kind. */
  readonly ownerOf: (rel: string) => string | undefined;
}

/** Whether one of `files` has a test of xUnit, NUnit or MSTest in it, not just a name like one. */
export const hasOtherDotnetTests = (rootDir: string, files: ReadonlyArray<string>): boolean =>
  files.some((f) => /[[,]\s*[\w.]*(?:Fact|Theory|Test|TestCase|TestCaseSource|TestMethod)(?:Attribute)?\s*[\](,]/.test(read(rootDir, f)));

/** The TUnit projects among `allFiles`, or `null` when there are none. */
export const findTUnit = (rootDir: string, allFiles: ReadonlyArray<string>): TUnitSuite | null => {
  const csprojs = allFiles.filter((f) => f.endsWith(".csproj"));
  if (csprojs.length === 0) return null;
  const direct = new Set(csprojs.filter((f) => REFERENCE.test(readXml(rootDir, f))));
  const shared = allFiles
    .filter((f) => SHARED_PROPS.test(f) && REFERENCE.test(readXml(rootDir, f)))
    .map((f) => Path.posix.dirname(f));
  const candidates = new Set(csprojs.filter((f) => direct.has(f) || shared.some((dir) => inDir(f, dir))));
  if (candidates.size === 0) return null;

  // A file belongs to the project in the nearest folder above it.
  const deepestFirst = csprojs
    .map((f) => ({ project: f, dir: Path.posix.dirname(f) }))
    .sort((a, b) => (b.dir === "." ? 0 : b.dir.length) - (a.dir === "." ? 0 : a.dir.length));
  const ownerOf = (rel: string) => deepestFirst.find(({ dir }) => inDir(rel, dir))?.project;

  const withTests = new Set<string>();
  const testFiles = allFiles.filter((f) => {
    if (!f.endsWith(".cs")) return false;
    const owner = ownerOf(f);
    if (owner === undefined || !candidates.has(owner) || !TEST_ATTRIBUTE.test(read(rootDir, f))) return false;
    withTests.add(owner);
    return true;
  });
  // Shared props reach every project below them, the ones without tests too.
  const projects = csprojs.filter((f) => direct.has(f) || withTests.has(f));
  if (projects.length === 0) return null;
  const ours = new Set(projects);
  return { projects, testFiles, owns: (rel) => ours.has(ownerOf(rel) ?? ""), ownerOf };
};

/**
 * `dotnet test` for the other projects of a solution that has TUnit projects too. Run on the whole
 * solution, it would fail on those, so it is pointed at the projects that `files` belong to.
 */
export const besideTUnit = (tunit: TUnitSuite, files: ReadonlyArray<string>, cmd: ReadonlyArray<string>): ReadonlyArray<string> => {
  const projects = [...new Set(files.flatMap((f) => (tunit.owns(f) ? [] : (tunit.ownerOf(f) ?? []))))];
  if (projects.length === 0) return cmd;
  if (projects.length === 1) return [...cmd, projects[0]!];
  const each = `projects="$1"; shift; code=0
while IFS= read -r project; do "$@" "$project" </dev/null || code=$?; done <<PROJECTS
$projects
PROJECTS
exit $code`;
  return ["sh", "-c", each, "sh", projects.join("\n"), ...cmd];
};

/** Every type a file declares. TUnit calls a nested one `Outer+Inner`; older versions, `Inner`. */
const declaredTypes = (source: string): Array<string> => {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  return [...code.matchAll(/\b(?:class|record|struct)\s+(?!class\b|struct\b)@?([\p{L}_][\p{L}\p{N}_]*)/gu)].map((m) => m[1]!);
};

/**
 * TUnit picks tests by path: /assembly/namespace/class/method. A `filter` starting with "/" is
 * such a path; any other is part of a method name. Unescaped, "(1)" would match every test.
 */
const treenodeFilter = (classes: ReadonlyArray<string>, filter: string | undefined): string | undefined => {
  if (filter?.startsWith("/")) return filter;
  if (classes.length === 0 && filter === undefined) return undefined;
  const cls = [...new Set(classes)].flatMap((c) => [`(${c})`, `(${c}+*)`]).join("|") || "*";
  const method = filter === undefined ? "*" : `*${filter.replace(/[\\()|&=!~[\]]/g, "\\$&").replaceAll("/", "*")}*`;
  return `/*/*/${cls}/${method}`;
};

/**
 * Builds each project, then runs the program that came out of it.
 *
 * - `dotnet test` won't do: before .NET 10 it ignores `--filter` for TUnit and runs every test,
 *   and from .NET 10 on it refuses to start, or not, depending on global.json.
 * - The build lives in the revision's own `.testfaf/`: `bin/` and `obj/` are hard links into other
 *   revisions. MSBuild names the program, because `dotnet run` can pick an old one from `bin/`.
 * - Exit code 8 means that no test ran. It is the result only when no project ran any.
 */
const SCRIPT = `
fail() { echo "[testfaf] $1" >&2; exit 2; }
command -v dotnet >/dev/null || { echo "[testfaf] dotnet not found: install the .NET SDK to run these tests" >&2; exit 127; }
jobs="$1" filter="$2"; shift 2
[ $# -gt 0 ] || fail "no project that references the TUnit package was found."
root="$PWD"; mkdir -p "$root/.testfaf"; log="$root/.testfaf/dotnet.log"
none=0; ran=0; status=0
while [ $# -gt 0 ]; do
  project="$root/$1" out="$root/.testfaf/$2"; shift 2
  exec 9>"$out.lock"
  if command -v flock >/dev/null; then flock 9; fi
  dotnet build "$project" --artifacts-path "$out" -v quiet >"$log" 2>&1 9>&- || {
    echo "[testfaf] $project does not build:" >&2
    tail -c 8000 "$log" >&2
    exit 2
  }
  exec 9>&-
  property() { dotnet msbuild "$project" -p:ArtifactsPath="$out" "$@"; }
  frameworks="$(property -getProperty:TargetFrameworks | tr ';' ' ')" || fail "MSBuild could not read $project."
  for framework in \${frameworks:-only}; do
    if [ "$framework" = only ]; then program="$(property -getProperty:TargetPath)"
    else program="$(property -getProperty:TargetPath -p:TargetFramework="$framework")"; fi
    [ -f "$program" ] || fail "the build of $project left no test program."
    (cd "$(dirname "$project")" && exec dotnet exec "$program" --maximum-parallel-tests "$jobs" \${filter:+--treenode-filter "$filter"}) </dev/null
    code=$?
    case $code in 0) ran=1 ;; 8) none=1 ;; *) status=$code ;; esac
  done
done
[ $status = 0 ] || exit $status
[ $ran = 0 ] && [ $none = 1 ] && exit 8
exit 0`.trim();

export const tunitCommand = (opts: {
  readonly rootDir: string;
  readonly projects: ReadonlyArray<string>;
  /** The files to run; `undefined` runs all of them. */
  readonly files: ReadonlyArray<string> | undefined;
  readonly filter: string | undefined;
  readonly jobs: number;
}): ReadonlyArray<string> => {
  const classes = (opts.files ?? []).flatMap((f) => declaredTypes(read(opts.rootDir, f)));
  // Files that declare no type hold no tests; without a class, the filter would pick them all.
  if (opts.files !== undefined && classes.length === 0) classes.push("testfaf-no-such-class");
  // The build folder is named after the project file, so two of the same name need two folders.
  const names = new Map<string, number>();
  const targets = opts.projects.flatMap((project) => {
    const name = Path.posix.basename(project).toLowerCase();
    const n = names.get(name) ?? 0;
    names.set(name, n + 1);
    return [project, n === 0 ? "dotnet" : `dotnet-${n}`];
  });
  const jobs = String(Math.max(1, Math.floor(opts.jobs)));
  return ["sh", "-c", SCRIPT, "sh", jobs, treenodeFilter(classes, opts.filter) ?? "", ...targets];
};

/** Adds up the summary each test program ends with. Without one, nothing ran. */
export const parseTUnit = (output: string, exitCode: number) => {
  const summaries = [
    ...output.matchAll(/^Test run summary: .*\r?\n\s+total: \d+\r?\n\s+failed: (\d+)\r?\n\s+succeeded: (\d+)\r?\n\s+skipped: (\d+)/gm),
  ];
  const sum = (i: number) => summaries.reduce((n, m) => n + Number(m[i]), 0);
  return { passed: sum(2), failed: sum(1) || (exitCode === 0 || exitCode === 8 ? 0 : 1), skipped: sum(3) };
};
