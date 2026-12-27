/**
 * Rstest (https://rstest.rs), the npm package `@rstest/core`. Not the Rust crate `rstest`,
 * whose tests cargo runs.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { optionValue } from "./args.ts";

/** The config files rstest looks for, in the project's root. */
export const RSTEST_CONFIG = /^rstest\.config\.[cm]?[jt]s$/;

/** Rstest's default `include`. Unlike jest it does not collect everything under `__tests__`. */
export const isRstestTestFile = (rel: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);

/**
 * Stands for "whatever rstest finds" in a suite's test files, when testfaf cannot tell which files
 * those are. A run that holds it names no files, so rstest leaves nothing out.
 */
export const WHOLE_PROJECT = ".";

export interface RstestFiles {
  readonly files: Array<string>;
  /** False when the config does not show which files are tests; `files` then holds `WHOLE_PROJECT`. */
  readonly exact: boolean;
  /** The project's own `include` chose the files, not rstest's default. */
  readonly chosen?: boolean;
}

/** One token of a config: a string, a comment, a regular expression, or a character that nests or splits. */
const TOKEN =
  /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<=[(,=:[!&|?{};>]\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/|[{}()[\],]/g;

/** The comma-separated parts of the `{` or `[` opening at `start`, without comments; null when it never closes. */
const partsOf = (code: string, start: number): Array<string> | null => {
  const parts: Array<string> = [];
  const tokens = new RegExp(TOKEN);
  let depth = 0;
  let part = "";
  let from = start + 1;
  tokens.lastIndex = start;
  for (let m = tokens.exec(code); m; m = tokens.exec(code)) {
    const [token] = m;
    if (/^\/[*/]/.test(token)) {
      part += code.slice(from, m.index);
      from = tokens.lastIndex;
    } else if (/^[{([]$/.test(token)) {
      depth++;
    } else if (/^[})\]]$/.test(token) ? --depth === 0 : token === "," && depth === 1) {
      parts.push((part + code.slice(from, m.index)).trim());
      part = "";
      from = tokens.lastIndex;
      if (depth === 0) return parts.filter((p) => p !== "");
    }
  }
  return null;
};

/** The options a config file writes out, as text; null when some may come from elsewhere. */
const optionsOf = (code: string): ReadonlyMap<string, string> | null => {
  if (code.trim() === "") return new Map();
  const open = /^[ \t]*(?:export\s+default|module\.exports\s*=)\s*(?:defineConfig\s*\(\s*)?\{/m.exec(code);
  const parts = open && partsOf(code, open.index + open[0].length - 1);
  if (!parts) return null;
  const options = new Map<string, string>();
  for (const part of parts) {
    const [, name, value] = /^["']?([\w$]+)["']?\s*(?::\s*([\s\S]+)|\([\s\S]*|$)/.exec(part) ?? [];
    if (name === undefined) return null; // `...shared` or `[computed]`
    options.set(name, value ?? "");
  }
  return options;
};

/** The strings of an array written out in full, or null. */
const stringsOf = (value: string): Array<string> | null => {
  const parts = value.startsWith("[") ? partsOf(value, 0) : null;
  return parts?.every((p) => /^(?:"[^"\\]*"|'[^'\\]*'|`[^`\\$]*`)$/.test(p)) ? parts.map((p) => p.slice(1, -1)) : null;
};

/** Writes `@(a|b)` as `{a,b}` and `?(a)` as `{a,}`, which Bun's globs have instead. */
const withBraces = (pattern: string): string =>
  pattern.replace(/([?@])\(([^()]*)\)/g, (_, kind: string, body: string) => `{${body.replaceAll("|", ",")}${kind === "?" ? "," : ""}}`);

/** `pattern` in the syntax of Bun's globs, which have `{a,b}` but no `@(a|b)` or `?(a)`; null when it has no equivalent. */
const toBunPattern = (pattern: string): string | null => {
  const glob = withBraces(pattern.replace(/^(?:<rootDir>\/|\.\/)+/, ""));
  // Rstest also takes `[id]` as a folder of that very name, so only the usual `[jt]s` is read here.
  return /^(?:[!/]|\.\.\/)|[()<>\\]|\[(?!(?:jt|tj|cm|mc)\])/.test(glob) ? null : glob;
};

/** The globs `value` lists; null when it cannot be read. */
const globsOf = (value: string): Array<string> | null => {
  const globs = stringsOf(value)?.map(toBunPattern);
  return globs?.every((g) => g !== null) ? globs : null;
};

const matches = (globs: ReadonlyArray<string>, file: string): boolean => globs.some((g) => new Bun.Glob(g).match(file));

/** Rstest skips a folder its `exclude` names, and so everything in it. */
const isExcluded = (globs: ReadonlyArray<string>, file: string): boolean =>
  globs.length > 0 && file.split("/").some((_, i, parts) => matches(globs, parts.slice(0, i + 1).join("/")));

interface ScriptFlags {
  /** The flags that decide which files are tests, as rstest takes them. */
  readonly args: ReadonlyArray<string>;
  /** The config `-c` names. */
  readonly config?: string;
  /** Whether a flag other than `-c` is among them. */
  readonly narrows: boolean;
  /** Why the script may run tests that `args` does not, and what to do; null when it doesn't. Such a run is never green. */
  readonly missed: string | null;
}

const FILE_FLAG = /^(--include|--exclude|--project|--root|-r|--config|-c|--config-loader)(?:=([\s\S]*))?$/;
const WORD = /&&|\|\||[;&|\n]|(?:[^\s"'\\;&|]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+/g;
const unquote = (word: string): string =>
  word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g, (_, double, single, escaped) => double?.replace(/\\(["\\$`])/g, "$1") ?? single ?? escaped);

/** Runs one or more scripts, named by patterns (`run-s lint "test:*"`). */
const RUN_ALL = /(?:^|\/)(?:run-[sp]|npm-run-all2?)$/;

/** npm-run-all's `{1}`, `{@}` and `{1:-default}`, filled in with the arguments after its own `--`. */
const fillIn = (task: string, args: ReadonlyArray<string>): string =>
  task.replace(/\{(?:[*@]|(\d+))(?::[-=]([^}]*))?\}/g, (_, n: string | undefined, fallback: string | undefined) =>
    (n === undefined ? args.join(" ") : (args[Number(n) - 1] ?? "")) || (fallback ?? ""),
  );

/** npm keeps the flags before `--` to itself; what comes after goes to the script. */
const afterDashes = (words: ReadonlyArray<string>): Array<string> => (words.includes("--") ? words.slice(words.indexOf("--") + 1) : []);

/** The scripts a command runs, each with the arguments it adds; null when it runs none of the project's. */
const scriptsRunBy = (scripts: Readonly<Record<string, string>>, words: ReadonlyArray<string>): Array<{ name: string; extra: Array<string> }> | null => {
  const all = words.findIndex((w) => RUN_ALL.test(unquote(w)));
  if (all >= 0) {
    const own = words.slice(all + 1);
    const args = afterDashes(own);
    return own.slice(0, own.length - args.length).flatMap((word) => {
      // The pattern ends at the first space, and may hold a `|` of its own.
      const [, pattern = "", tail = ""] = /^\s*(\S*)([\s\S]*)$/.exec(fillIn(unquote(word), args)) ?? [];
      const rest = tail.match(WORD) ?? [];
      if (pattern === "" || pattern.startsWith("-")) return [];
      // `:` separates the parts of a name as `/` does those of a path, so `test:*` leaves `test:a:b` out.
      const swap = (s: string) => s.replace(/[:/]/g, (c) => (c === ":" ? "/" : ":"));
      const glob = new Bun.Glob(swap(withBraces(pattern)));
      return Object.keys(scripts).filter((n) => n === pattern || glob.match(swap(n))).map((name) => ({ name, extra: afterDashes(rest) }));
    });
  }
  const at = words.findIndex((w) => /^(?:npm|pnpm|yarn|bun)$/.test(w));
  const nameAt = at < 0 ? -1 : words.findIndex((w, i) => i > at && !w.startsWith("-") && !/^run(?:-script)?$/.test(w));
  const name = nameAt < 0 ? "" : unquote(words[nameAt]!);
  if (typeof scripts[name] !== "string") return null;
  const rest = words.slice(nameAt + 1);
  return [{ name, extra: words[at] === "npm" ? afterDashes(rest) : rest.filter((w) => w !== "--") }];
};

/** The commands `scripts[name]` runs, as words still in their quotes, following the other scripts it runs. */
const commandsOf = (scripts: Readonly<Record<string, string>>, name: string, seen: ReadonlyArray<string> = []): Array<Array<string>> => {
  const commands: Array<Array<string>> = [[]];
  for (const [word] of (scripts[name] ?? "").matchAll(WORD)) {
    if (/^(?:&&|\|\||[;&|\n])$/.test(word)) commands.push([]);
    else commands.at(-1)!.push(word);
  }
  return commands.flatMap((words) => {
    const others = scriptsRunBy(scripts, words);
    if (others === null) return [words];
    return others
      .filter((o) => o.name !== name && !seen.includes(o.name))
      .flatMap((o) => {
        const inner = commandsOf(scripts, o.name, [...seen, name]);
        return inner.map((c, i) => (i === inner.length - 1 ? [...c, ...o.extra] : c));
      });
  });
};

/** What the project's `test` script tells rstest about its test files. */
export const rstestScriptFlags = (rootDir: string): ScriptFlags => {
  let scripts: Record<string, string> = {};
  try {
    scripts = (JSON.parse(Fs.readFileSync(Path.join(rootDir, "package.json"), "utf-8")) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    // No package.json to read, so no flags.
  }
  const runs: Array<Omit<ScriptFlags, "missed"> & { readonly computed: boolean }> = [];
  for (const words of commandsOf(scripts, "test")) {
    const at = words.findIndex((w) => /(?:^|\/)rstest$/.test(unquote(w)));
    if (at < 0) continue;
    const args: Array<string> = [];
    let config: string | undefined;
    let narrows = false;
    let computed = false;
    for (let i = at + 1; i < words.length; i++) {
      const [, flag, joined] = FILE_FLAG.exec(unquote(words[i]!)) ?? [];
      if (flag === undefined) continue;
      const raw = joined === undefined ? words[++i] : words[i];
      if (raw === undefined) break;
      // The shell fills these in, and testfaf does not run the script.
      if (/[$`]/.test(raw.replace(/'[^']*'/g, ""))) computed = true;
      const value = joined ?? unquote(raw);
      args.push(flag, value);
      if (flag === "-c" || flag === "--config") config = Path.posix.normalize(value);
      else if (flag !== "--config-loader") narrows = true;
    }
    runs.push({ args, narrows, computed, ...(config !== undefined ? { config } : {}) });
  }
  const [first] = runs;
  if (!first) return { args: [], narrows: false, missed: null };
  const { computed, ...flags } = first;
  if (computed) {
    return { args: [], narrows: false, missed: "the `test` script gives rstest a flag with a shell variable, which testfaf cannot fill in. Write its value out." };
  }
  const differs = runs.some((r) => JSON.stringify(r.args) !== JSON.stringify(first.args));
  return { ...flags, missed: differs ? "the `test` script runs rstest more than once with different flags, and testfaf runs only the first. Use one command, for example with `projects` in the config." : null };
};

const DEFAULT_EXCLUDE = ["**/node_modules/**", "**/dist/**", "**/.{idea,git,cache,output,temp}/**"];
const ANY_CONFIG = /(?:^|\/)rstest[^/]*\.config\.[cm]?[jt]s$|(?:^|\/)rstest\.[^/]*config[^/]*\.[cm]?[jt]s$/;
/** Options that decide which files are tests. */
const FILE_OPTIONS = ["include", "includeSource", "exclude", "root", "extends", "projects"];

/**
 * The files `rstest run` would run in `rootDir`: those its config includes, and sources with
 * in-source tests. The config is read as text, never executed, so one that computes its patterns
 * (or takes them from another file) is left to rstest itself: see `WHOLE_PROJECT`. So are flags in
 * the `test` script that choose files, other than the config's name.
 */
export const rstestTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): RstestFiles => {
  const read = (rel: string): string => {
    try {
      return Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
    } catch {
      return "";
    }
  };
  const byName = allFiles.filter(isRstestTestFile);
  // The files with a test's name stay listed, so no other runner takes them for its own.
  const whole = { files: [WHOLE_PROJECT, ...byName], exact: false };

  const flags = rstestScriptFlags(rootDir);
  // `--include`, `--root` and the like are passed on, and rstest works out what they come to.
  if (flags.narrows || (flags.config !== undefined && !allFiles.includes(flags.config))) return whole;
  const config = flags.config ?? allFiles.find((f) => RSTEST_CONFIG.test(f));
  if (config === undefined) return { files: byName, exact: true };
  const options = optionsOf(read(config));
  if (!options || options.has("root") || options.has("extends")) return whole;

  const projects = options.get("projects");
  if (projects !== undefined) {
    // Each project has patterns of its own. Without any, the default ones hold everywhere.
    const named = stringsOf(projects);
    const plain =
      named?.every((p) => !/\.[cm]?[jt]s$/.test(p) || ANY_CONFIG.test(p)) &&
      FILE_OPTIONS.every((o) => o === "projects" || !options.has(o)) &&
      allFiles
        .filter((f) => f !== config && ANY_CONFIG.test(f))
        .every((f) => {
          const own = optionsOf(read(f));
          return own !== null && FILE_OPTIONS.every((o) => !own.has(o));
        });
    return plain ? { files: byName, exact: true } : whole;
  }

  const globs = (name: string) => (options.has(name) ? globsOf(options.get(name)!) : []);
  const include = globs("include");
  const includeSource = globs("includeSource");
  const exclude = globs("exclude")?.map((g) => g.replace(/\/$/, ""));
  if (!include || !includeSource || !exclude) return whole;

  // testfaf does not look into some folders (`examples/`, `fixtures/`), but this config may.
  const unseen = [...include, ...includeSource].some((glob) => {
    const folder = /^(?:[^*?[{/]+\/)+/.exec(glob)?.[0];
    return folder !== undefined && !allFiles.some((f) => f.startsWith(folder)) && Fs.existsSync(Path.join(rootDir, folder));
  });
  if (unseen) return whole;

  const isTest = (f: string) =>
    (options.has("include") ? matches(include, f) : isRstestTestFile(f)) ||
    (matches(includeSource, f) && read(f).includes("import.meta.rstest"));
  const excluded = [...DEFAULT_EXCLUDE, ...exclude];
  return { files: allFiles.filter((f) => isTest(f) && !isExcluded(excluded, f)), exact: true, chosen: options.has("include") };
};

/**
 * Whether the project's rstest can be told to run exactly one file. Before 0.12 a path also
 * matches every longer path that contains it (`src/a.test.ts` runs `lib/src/a.test.ts` too), so
 * two shards could run the same tests. A version that cannot be read counts as current.
 */
export const rstestMatchesExactly = (rootDir: string): boolean => {
  try {
    const path = Path.join(rootDir, "node_modules", "@rstest", "core", "package.json");
    const [major, minor] = (JSON.parse(Fs.readFileSync(path, "utf-8")) as { version: string }).version.split(".").map(Number);
    return !(major === 0 && minor! < 12);
  } catch {
    return true;
  }
};

/** Arguments after the `rstest` program itself. */
export const rstestArgs = (rootDir: string, files: ReadonlyArray<string>, filter?: string): Array<string> => [
  "run",
  ...rstestScriptFlags(rootDir).args,
  // Quotes that reach rstest make it match the whole path.
  ...(files.includes(WHOLE_PROJECT) ? [] : rstestMatchesExactly(rootDir) ? files.map((f) => `"${f}"`) : files),
  "--pool.maxWorkers=1",
  // Named, since rstest prints a Markdown report instead when it thinks an agent is reading. The
  // JUnit report goes to stdout (no flag sets a path), and comes last because it is named last.
  "--reporter=default",
  "--reporter=junit",
  ...(filter ? optionValue("-t", "--testNamePattern", filter) : []),
];

/** Counts from the summary: "      Tests 1 failed | 2 passed | 1 skipped | 1 todo (5)", or "Tests no tests". */
export const parseRstestCounts = (output: string, exitCode: number) => {
  // The last such line is the summary; tests can print lines that look alike.
  const line = [...output.matchAll(/^\s*Tests (no tests|\d+ (?:failed|passed|skipped|todo)\b.*)$/gm)].at(-1)?.[1] ?? "";
  const count = (word: string) => Number(line.match(new RegExp(`(\\d+) ${word}\\b`))?.[1] ?? 0);
  return {
    passed: count("passed"),
    // A file that fails to load is not in the counts, only in the exit code.
    failed: count("failed") || (exitCode === 0 ? 0 : 1),
    skipped: count("skipped") + count("todo"),
  };
};
