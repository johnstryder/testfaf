import * as Fs from "node:fs";
import * as Path from "node:path";

const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_NAME = /(?:^|\/)(?:(?:[^/]*[_.])?test\.(?:[cm]?[jt]s|[jt]sx)|__tests__\/.*\.(?:[cm]?[jt]s|[jt]sx))$/;

/** Deno's default test file names. */
export const isDenoTestFile = (rel: string): boolean => TEST_NAME.test(rel);

/** Written for Deno: no other runner can run these. */
const DENO_API = /\bDeno\.test\b|["'](?:jsr:|https:\/\/deno\.land\/)?@?std(?:@[^/"']*)?\/testing\b/;
/** Written for another runner, which finds and runs these itself. */
const OTHER_RUNNER = /["'](?:npm:)?(?:vitest|bun:test|@jest\/globals|@playwright\/test)(?:@[^"']*)?["']/;

interface DenoConfig {
  /** Folder of the config file relative to the project, `""` for the project's own. */
  readonly dir: string;
  readonly tasks?: Record<string, string | { readonly command?: string }>;
  readonly test?: { readonly include?: Array<string>; readonly exclude?: Array<string>; readonly permissions?: unknown };
  readonly exclude?: Array<string>;
  readonly workspace?: Array<string> | { readonly members?: Array<string> };
}

const readText = (path: string): string => {
  try {
    return Fs.readFileSync(path, "utf-8");
  } catch {
    return "";
  }
};

/** JSON with comments and trailing commas, which Deno accepts in both of its config files. */
const parseJsonc = (text: string): Record<string, unknown> => {
  const json = text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "$1")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, "$1");
  try {
    return (JSON.parse(json) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const readConfig = (rootDir: string, dir: string): DenoConfig | null => {
  const name = ["deno.json", "deno.jsonc"].find((n) => Fs.existsSync(Path.join(rootDir, dir, n)));
  return name ? { ...parseJsonc(readText(Path.join(rootDir, dir, name))), dir } : null;
};

/** The project's own config, then those of its workspace members. Other nested ones are not read by Deno. */
const readConfigs = (rootDir: string): Array<DenoConfig> => {
  const root = readConfig(rootDir, "");
  if (!root) return [];
  const members = (Array.isArray(root.workspace) ? root.workspace : root.workspace?.members) ?? [];
  const dirs = members.flatMap((m) => {
    const dir = Path.posix.normalize(m).replace(/\/$/, "");
    if (!/[*?[]/.test(dir)) return [dir];
    return [...new Bun.Glob(`${dir}/deno.{json,jsonc}`).scanSync({ cwd: rootDir })].map((f) => Path.posix.dirname(f));
  });
  return [root, ...[...new Set(dirs)].flatMap((dir) => readConfig(rootDir, dir) ?? [])];
};

/** How `pattern` names `rel`: as a folder above it, or as the file itself (by path or glob). */
const matches = (dir: string, pattern: string, rel: string): "folder" | "file" | null => {
  const path = Path.posix.join(dir, pattern).replace(/\/$/, "");
  if (path === "." || rel.startsWith(`${path}/`)) return "folder";
  if (rel === path) return "file";
  // Deno's globs have no `{a,b}`.
  return /[*?[]/.test(path) && new Bun.Glob(path.replace(/[{}]/g, "\\$&")).match(rel) ? "file" : null;
};

/** Test files among `files`: those named like tests, and any script that `include` names itself. */
const included = (dir: string, include: ReadonlyArray<string> | undefined, files: ReadonlyArray<string>) =>
  files.filter((f) => {
    if (!include) return TEST_NAME.test(f);
    const how = include.map((p) => matches(dir, p, f));
    return how.includes("file") || (how.includes("folder") && TEST_NAME.test(f));
  });

const isExcluded = (configs: ReadonlyArray<DenoConfig>, rel: string): boolean =>
  configs.some((c) => {
    let out = false;
    for (const raw of [...(c.exclude ?? []), ...(c.test?.exclude ?? [])]) {
      const negated = raw.startsWith("!");
      if (matches(c.dir, negated ? raw.slice(1) : raw, rel)) out = !negated;
    }
    return out;
  });

/** Flags of a `test` task that decide whether tests can run or pass, so a shard needs them too. */
const KEPT_FLAG =
  /^(?:-[ARWNESIP]+(?:=.*)?|-c|--(?:allow|deny|ignore-(?:env|read)|permission-set|no-prompt|unstable|no-check|check|env|config|no-config|import-map|node-modules|vendor|lock|no-lock|frozen|cached-only|no-remote|no-npm|location|preload|require|conditions|v8-flags|cert|trace-leaks|sanitize|retry|repeats)(?:[-=].*)?)$/;
/** Flags whose value may be the next word. */
const VALUE_FLAG =
  /^(?:-c|--(?:config|import-map|location|preload|require|conditions|cert|retry|repeats|filter|reporter|junit-path|shard|related|ext|seed|coverage-threshold|watch-exclude))$/;

interface DenoTask {
  readonly flags: Array<string>;
  readonly paths: Array<string>;
}

/** The first `deno test` in the project's `test` task (or package.json script), or null. */
const testTask = (rootDir: string, root: DenoConfig | undefined): DenoTask | null => {
  const task = root?.tasks?.test;
  const scripts = parseJsonc(readText(Path.join(rootDir, "package.json"))).scripts as Record<string, string> | undefined;
  for (const command of [typeof task === "string" ? task : task?.command, scripts?.test]) {
    const words = [...(command ?? "").matchAll(/&&|\|\||[;|]|(?:[^\s;|&"']|"[^"]*"|'[^']*')+/g)].map((m) =>
      m[0].replace(/["']/g, ""),
    );
    const start = words.findIndex((w, i) => w === "deno" && words[i + 1] === "test");
    if (start < 0) continue;
    const flags: Array<string> = [];
    const paths: Array<string> = [];
    for (let i = start + 2; i < words.length && !/^(?:&&|\|\||[;|]|--)$/.test(words[i]!); i++) {
      const word = words[i]!;
      if (!word.startsWith("-")) {
        paths.push(word);
        continue;
      }
      const taken = VALUE_FLAG.test(word) ? [word, words[++i] ?? ""] : [word];
      // A shell would fill in `$NAME`; no shell reads a shard's command.
      if (KEPT_FLAG.test(word) && !taken.some((w) => w.includes("$"))) flags.push(...taken);
    }
    return { flags, paths };
  }
  return null;
};

export interface DenoSuite {
  readonly confidence: number;
  readonly reason: string;
  readonly testFiles: Array<string>;
}

/** The files `deno test` would run in this project, as far as `allFiles` lists them. */
export const denoTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> => {
  const configs = readConfigs(rootDir);
  const kept = allFiles.filter((f) => SCRIPT.test(f) && !isExcluded(configs, f));
  const named = included("", testTask(rootDir, configs[0])?.paths ?? [], kept);
  // Without paths in the task, or when they lead nowhere, Deno's own rules decide.
  return named.length > 0 ? named : included("", configs[0]?.test?.include, kept);
};

/**
 * The Deno suite of a project with a Deno config or lock file, or a `test` script that runs
 * `deno test`. Many Node and Bun projects have a deno.json only to publish, lint or format, so
 * next to another JS runner, whose test files are `otherTests`, only files written for Deno
 * count, and Deno comes first only when that leaves the other runner nothing.
 */
export const detectDeno = (
  rootDir: string,
  allFiles: ReadonlyArray<string>,
  otherTests: ReadonlyArray<string> | null,
): DenoSuite | null => {
  const marker = ["deno.json", "deno.jsonc", "deno.lock"].find((f) => allFiles.includes(f));
  const task = testTask(rootDir, readConfigs(rootDir)[0]);
  if (!marker && !task) return null;
  const reason = task ? "The project's test task runs deno test" : `Found ${marker}`;
  const found = denoTestFiles(rootDir, allFiles).map((file) => ({ file, text: readText(Path.join(rootDir, file)) }));
  const notOthers = found.filter(({ text }) => !OTHER_RUNNER.test(text));
  if (!otherTests) {
    const testFiles = notOthers.map(({ file }) => file);
    return { confidence: testFiles.length === 0 ? 0.75 : task ? 0.98 : 0.95, reason, testFiles };
  }
  const testFiles = notOthers.filter(({ text }) => DENO_API.test(text)).map(({ file }) => file);
  if (testFiles.length === 0) return null;
  return { confidence: otherTests.every((f) => testFiles.includes(f)) ? 0.99 : 0.83, reason, testFiles };
};

/**
 * `deno test` over `files`, with the permissions the project itself gives its tests: the flags of
 * its `test` task, else `test.permissions` in its config (Deno 2.5+, needs `-P`), else none.
 */
export const denoCommand = (rootDir: string, files: ReadonlyArray<string>, filter: string | undefined): Array<string> => {
  const configs = readConfigs(rootDir);
  const flags = testTask(rootDir, configs[0])?.flags ?? [];
  const grants = flags.some((f) => /^(?:-[ARWNESIP]|--(?:allow-(?!scripts)|permission-set))/.test(f));
  const fromConfig = !grants && configs.some((c) => c.test?.permissions !== undefined);
  return [
    "deno",
    "test",
    ...flags,
    ...(fromConfig ? ["-P"] : []),
    "--permit-no-files",
    ...(filter ? [`--filter=${filter}`] : []),
    ...files.map((f) => (Path.isAbsolute(f) ? f : `./${f}`)),
  ];
};

/** `output` without colors. Test steps, in brackets in the summary, are parts of a test and not counted. */
export const parseDenoCounts = (output: string, exitCode: number) => {
  // "FAILED | 3 passed (2 steps) | 1 failed (1 step) | 1 ignored | 2 filtered out (77ms)". Tests can
  // print such a line too, so the last one counts. There is none when type checking or loading fails.
  const m = [
    ...output.matchAll(/^(?:ok|FAILED) \| (\d+) passed(?: \([^)]*\))? \| (\d+) failed(?: \([^)]*\))?(?: \| (\d+) ignored)?/gm),
  ].at(-1);
  return {
    passed: Number(m?.[1] ?? 0),
    failed: Number(m?.[2] ?? 0) || (exitCode === 0 ? 0 : 1),
    skipped: Number(m?.[3] ?? 0),
  };
};
