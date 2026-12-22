import * as Fs from "node:fs";
import * as Path from "node:path";

/**
 * Odin tests are procedures marked `@(test)`, in any `.odin` file. `odin test <dir>` builds and
 * runs one package, which is one folder, so a package is what testfaf shards: `./math`, or `./`
 * for the top folder. Tests of the packages it imports are not run along with it.
 */
const packageDir = (dir: string): string => (dir === "." ? "./" : `./${dir}`);

/** The source without its comments (Odin's nest) and with every string literal emptied. */
const codeOnly = (source: string): string => {
  const token = /\/\/[^\n]*|\/\*|"(?:\\.|[^"\\\n])*"|`[^`]*`|'(?:\\.|[^'\\\n])*'/g;
  const edge = /\/\*|\*\//g;
  let code = "";
  let at = 0;
  for (let m = token.exec(source); m !== null; m = token.exec(source)) {
    code += source.slice(at, m.index) + (m[0] === "/*" || m[0].startsWith("//") ? " " : '""');
    at = token.lastIndex;
    if (m[0] !== "/*") continue;
    edge.lastIndex = at;
    let depth = 1;
    while (depth > 0) {
      const e = edge.exec(source);
      if (e === null) return code;
      depth += e[0] === "/*" ? 1 : -1;
    }
    at = token.lastIndex = edge.lastIndex;
  }
  return code + source.slice(at);
};

/** Whether the source marks a procedure as a test: `@(test)`, `@test`, `@(require, test)`. */
export const hasOdinTest = (source: string): boolean =>
  /@\s*(?:test\b|\(\s*(?:[^()]*,\s*)?test\s*[,)])/.test(codeOnly(source));

/** Every package with a test in it. No file name or manifest marks one, so the sources are read. */
export const odinTestPackages = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> => {
  const found = new Set<string>();
  for (const f of allFiles) {
    if (!f.endsWith(".odin")) continue;
    const dir = packageDir(Path.posix.dirname(f));
    if (found.has(dir)) continue;
    try {
      if (hasOdinTest(Fs.readFileSync(Path.join(rootDir, f), "utf-8"))) found.add(dir);
    } catch {
      // unreadable: no tests to find
    }
  }
  return [...found].sort();
};

/** The packages of the files or folders a caller named, each once: no two shards share a package. */
export const odinPackagesOf = (files: ReadonlyArray<string>): Array<string> => [
  ...new Set(
    files.map((f) => {
      const norm = Path.posix.normalize(f).replace(/\/$/, "");
      return packageDir(norm.endsWith(".odin") ? Path.posix.dirname(norm) : norm);
    }),
  ),
];

const isDirectory = (path: string): boolean => Fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The collections and `-define:`s a package is built with. Odin has no manifest, but projects
 * tell the language server the same things in an `ols.json`; the nearest one above the package
 * is used. Its other `checker_args` (`-vet`, `-strict-style`) are lint, not needed to build.
 */
const projectFlags = (rootDir: string, pkg: string, ours: ReadonlySet<string>): Array<string> => {
  for (let dir = Path.posix.normalize(pkg); ; dir = Path.posix.dirname(dir)) {
    const file = Path.join(rootDir, dir, "ols.json");
    if (Fs.existsSync(file)) {
      let config: unknown;
      try {
        config = JSON.parse(Fs.readFileSync(file, "utf-8"));
      } catch {
        return [];
      }
      if (!isRecord(config)) return [];
      const flags: Array<string> = [];
      for (const c of Array.isArray(config.collections) ? config.collections : []) {
        if (!isRecord(c) || typeof c.name !== "string" || typeof c.path !== "string") continue;
        // The compiler brings these itself and refuses them twice. A path that only exists on
        // someone else's machine would stop the build, even of a package that never uses it.
        if (["base", "core", "vendor"].includes(c.name)) continue;
        const path = Path.isAbsolute(c.path) ? c.path : Path.posix.join(dir, c.path);
        if (isDirectory(Path.resolve(rootDir, path))) flags.push(`-collection:${c.name}=${path}`);
      }
      const args = typeof config.checker_args === "string" ? config.checker_args.split(/\s+/) : [];
      for (const arg of args) {
        const name = /^-define:(\w+)=/.exec(arg)?.[1];
        // Defining a name twice is an error.
        if (name && !ours.has(name)) flags.push(arg);
      }
      return flags;
    }
    if (dir === "." || dir.startsWith("..")) return [];
  }
};

const shellQuote = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

/**
 * Runs the packages one after the other, and fails when any of them did.
 *
 * - `odin test` names its program after the package's folder and puts it in the current folder,
 *   so shards would overwrite each other's (`a/util`, `b/util`). Each shard builds in its own,
 *   under `.testfaf` so that what a killed run leaves goes away with the workspace.
 * - The compiler refuses a package without tests. Here that is one whose tests are all for
 *   another platform (`#+build windows`, `x_windows.odin`): nothing to run, not a failure. The
 *   same error about a package it imports starts with a file position, and stays one.
 */
const script = (runs: ReadonlyArray<string>) => `
command -v odin >/dev/null 2>&1 || { echo "[testfaf] odin not found: install it to run these tests" >&2; exit 127; }
mkdir -p .testfaf && T="$(mktemp -d "$PWD/.testfaf/odin.XXXXXX")" || exit 1
trap 'rm -rf "$T"' EXIT
EMPTY='^(Cannot test package; no procedures with @[(]test[)]|Syntax Error: Directory contains no [.]odin files for the specified platform)'
status=0
run() {
  echo "[testfaf] odin test $1" >&2
  { { odin test "$@" -out:"$T/tests.bin" 2>&1 >&3 3>&-; echo $? >"$T/code"; } | tee "$T/err" >&2; } 3>&1
  [ "$(cat "$T/code")" = 0 ] || grep -Eq "$EMPTY" "$T/err" || status=1
}
${runs.join("\n")}
exit $status`;

/** `filter` is Odin's own: exact test names, comma-separated, each optionally `package.name`. */
export const odinCommand = (opts: {
  readonly rootDir: string;
  readonly packages: ReadonlyArray<string>;
  readonly filter: string | undefined;
  /** How many tests of a package run at once. Odin's default is one per CPU, in every shard. */
  readonly threads: number;
}): ReadonlyArray<string> => {
  const defines = {
    ODIN_TEST_THREADS: String(Math.max(1, Math.floor(opts.threads))),
    ODIN_TEST_FANCY: "false",
    ...(opts.filter !== undefined ? { ODIN_TEST_NAMES: opts.filter } : {}),
  };
  const own = Object.entries(defines).map(([name, value]) => `-define:${name}=${value}`);
  const names = new Set(Object.keys(defines));
  const runs = odinPackagesOf(opts.packages).map((pkg) =>
    ["run", ...[pkg, ...projectFlags(opts.rootDir, pkg, names), ...own].map(shellQuote)].join(" "),
  );
  return ["sh", "-c", script(runs).trim()];
};

/**
 * Sums each package's summary line, such as "Finished 3 tests in 1.2ms. 1 test failed.",
 * "Finished 1 test in 90µs. The test was successful." or "... All tests failed.". Tests that
 * never got to run ("2 tests were left undone") are in neither count.
 */
export const odinCounts = (output: string, exitCode: number) => {
  let passed = 0;
  let failed = 0;
  for (const m of output.matchAll(/^Finished (\d+) tests? in \S+\. (.*(?:successful|failed|left undone)\.)$/gm)) {
    const done = Number(m[1]);
    const bad = /(?:All tests|The test) failed\.$/.test(m[2]!)
      ? done
      : Number(/(\d+) tests? failed\.$/.exec(m[2]!)?.[1] ?? 0);
    passed += done - bad;
    failed += bad;
  }
  return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped: 0 };
};
