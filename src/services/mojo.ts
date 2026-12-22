/**
 * Mojo has no test command: a test file is a program whose `main()` runs a `TestSuite`, so a
 * shard runs its files one by one with `mojo run`.
 * https://mojolang.org/docs/tools/testing-reference.md
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import type { ParsedTestCounts } from "./detector.ts";

const MANIFESTS = ["pixi.toml", "mojoproject.toml", "pyproject.toml"];

const read = (path: string): string => {
  try {
    return Fs.readFileSync(path, "utf-8");
  } catch {
    return "";
  }
};

export const isMojoTestFile = (rel: string): boolean => /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.mojo$/.test(rel);

/**
 * The project's test files. A helper such as `test_utils.mojo`, with no `main()` and no tests,
 * is not one. A file with tests but no `main()` is: Mojo fails it, which beats passing it over.
 */
export const mojoTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> =>
  allFiles.filter(
    (f) => isMojoTestFile(f) && /^(?:def|fn)\s+(?:main|test_\w*)\s*\(/m.test(read(Path.join(rootDir, f))),
  );

/** Whether a manifest in the top folder depends on Mojo, itself or as part of `max` / `modular`. */
export const declaresMojo = (rootDir: string): boolean =>
  Fs.existsSync(Path.join(rootDir, "mojoproject.toml")) ||
  MANIFESTS.some((name) =>
    /^\s*"?(?:mojo|mojo-compiler|max|modular)"?\s*=\s*["{]|["'](?:mojo|mojo-compiler|max|modular)\s*(?:[<>=~!;[][^"']*)?["']/m.test(
      read(Path.join(rootDir, name)),
    ),
  );

/** Import folders: those the project's own tasks pass with `-I`, then the top folder and `src`. */
const importPaths = (rootDir: string): Array<string> => {
  const found = new Set<string>();
  for (const name of MANIFESTS) {
    for (const [, raw] of read(Path.join(rootDir, name)).matchAll(/(?<=^|[\s"'])-I\s*([^\s"'`,;&|()$\\]+)/gm)) {
      const rel = Path.posix.normalize(raw!).replace(/(?<=.)\/$/, "");
      if (!Path.isAbsolute(rel) && rel !== ".." && !rel.startsWith("../")) found.add(rel);
    }
  }
  return [...found, ".", "src"].filter(
    (dir, i, all) => all.indexOf(dir) === i && Fs.existsSync(Path.join(rootDir, dir)),
  );
};

const PIXI_ENV = ".pixi/envs/default";

/** The project's own Mojo before one on PATH: a project pins the version it compiles with. */
const mojoBin = (rootDir: string): string =>
  [`${PIXI_ENV}/bin/mojo`, ".venv/bin/mojo", "venv/bin/mojo"]
    .map((rel) => Path.join(rootDir, rel))
    .find((path) => Fs.existsSync(path)) ?? "mojo";

const shellQuote = (arg: string): string => `'${arg.replace(/'/g, "'\\''")}'`;

/**
 * - Every file runs, whatever the ones before it did, and any failure fails the shard.
 * - Lines on both streams mark where a file starts, so `parseMojoOutput` can tell files apart.
 * - `--only` takes exact names, so a filter first lists the file's tests with `--skip-all`.
 */
export const mojoCommand = (opts: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  /** An extended regex that picks tests by name; without it, all of them run. */
  readonly filter: string | undefined;
}): ReadonlyArray<string> => {
  const bin = mojoBin(opts.rootDir);
  const mojo = shellQuote(bin);
  const pixiEnv = Path.join(opts.rootDir, PIXI_ENV);
  // What `pixi run` sets: without MODULAR_HOME, a conda Mojo does not find its standard library.
  const activate = bin.startsWith(pixiEnv)
    ? `export CONDA_PREFIX=${shellQuote(pixiEnv)}; export MODULAR_HOME="$CONDA_PREFIX/share/max" PATH="$CONDA_PREFIX/bin:$PATH"\n`
    : "";
  const run = `${mojo} run ${importPaths(opts.rootDir).map((dir) => `-I ${shellQuote(dir)}`).join(" ")} "$file"`;
  const pick =
    opts.filter === undefined
      ? `${run} </dev/null`
      : `if list=$(${run} --skip-all </dev/null); then
    names=$(printf '%s\\n' "$list" | sed -nE 's/^ *(skip|SKIP) +\\[[^]]*\\] +([A-Za-z0-9_]+) *$/\\2/p' | grep -E -e ${shellQuote(opts.filter)})
    case $? in
      0) ${run} --only $names </dev/null ;;
      1) echo "[testfaf] no test matches" >&2; continue ;;
      *) (exit 2) ;;
    esac
  else (exit 1); fi`;
  const script = `${activate}command -v ${mojo} >/dev/null 2>&1 || { echo "[testfaf] mojo not found: install it to run these tests" >&2; exit 127; }
status=0
for file in "$@"; do
  printf '\\n[testfaf] mojo run %s\\n' "$file"
  printf '\\n[testfaf] mojo run %s\\n' "$file" >&2
  ${pick}
  code=$?
  [ $code = 0 ] || { printf '\\n[testfaf] exit %s\\n' $code >&2; status=1; }
done
exit $status`;
  return ["sh", "-c", script, "sh", ...opts.files];
};

/** What each file's program printed on one stream. */
const byFile = (text: string): Map<string, string> => {
  const [, ...parts] = text.split(/^\[testfaf\] mojo run (.+)$/m);
  const out = new Map<string, string>();
  for (let i = 0; i < parts.length; i += 2) out.set(parts[i]!, parts[i + 1]!);
  return out;
};

/**
 * Adds up the files' reports, which are on stdout for a file that passed and on stderr for one
 * that failed: "Summary [ 0.034 ] 2 tests run: 1 passed , 1 failed , 0 skipped". A file without
 * one (it does not compile, it aborted, or its `main()` checks things without a `TestSuite`)
 * counts as one test.
 */
export const parseMojoOutput = (stdout: string, stderr: string, exitCode: number): ParsedTestCounts => {
  const errors = byFile(stderr);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const [file, out] of byFile(stdout)) {
    const err = errors.get(file) ?? "";
    if (/^\[testfaf\] no test matches$/m.test(err)) continue;
    const broke = /^\[testfaf\] exit \d+$/m.test(err);
    // The last one is the suite's own: a test can print a line that looks alike before it.
    const summary = [
      ...(broke ? `${out}\n${err}` : out).matchAll(
        /^Summary \[[^\]]*\] \d+ tests? run: (\d+) passed\s*, (\d+) failed\s*, (\d+) skipped\s*$/gim,
      ),
    ].at(-1);
    passed += summary ? Number(summary[1]) : broke ? 0 : 1;
    failed += Math.max(Number(summary?.[2] ?? 0), broke ? 1 : 0);
    skipped += Number(summary?.[3] ?? 0);
  }
  return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
};
