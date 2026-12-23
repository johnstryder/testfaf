/**
 * Vitest test file discovery. Follows Vitest's default `include` and `exclude` patterns unless a
 * `vitest.config.*` or `vite.config.*` overrides them. Configs are read as text, never executed.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";

/** Root or project-level Vitest config files, in Vitest's lookup order. */
export const VITEST_CONFIG = /^vitest\.config\.[cm]?[jt]s$/;
const VITE_CONFIG = /^vite\.config\.[cm]?[jt]s$/;

/** Vitest's default `include`: `**\/*.{test,spec}.?(c|m)[jt]s?(x)`. */
export const isVitestTestFile = (rel: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);

const DEFAULT_INCLUDE_GLOB = "**/*.{test,spec}.{c,m,}[jt]s{x,}";

const DEFAULT_EXCLUDE: ReadonlyArray<string> = [
  "**/node_modules/**",
  "**/dist/**",
  "**/cypress/**",
  "**/.{idea,git,cache,output,temp}/**",
  "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
];

export interface VitestFiles {
  readonly files: Array<string>;
  /** True when the project's own `include` chose the files, not Vitest's default. */
  readonly chosen: boolean;
}

/** One token of a JS/TS config: a string, comment, regex literal, or nesting/splitting punctuation. */
const TOKEN =
  /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<=[(,=:[!&|?{};>]\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/|[{}()[\],]/g;

/** The comma-separated parts of the `{`, `[`, or `(` opening at `start`, without comments; null if unclosed. */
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

/** Parses `{ key: value, ... }` starting at `start` into a map; skips spreads and computed keys. */
const objectEntries = (code: string, start: number): ReadonlyMap<string, string> | null => {
  const parts = partsOf(code, start);
  if (!parts) return null;
  const entries = new Map<string, string>();
  for (const part of parts) {
    const [, name, value] = /^["']?([\w$]+)["']?\s*(?::\s*([\s\S]+)|\([\s\S]*|$)/.exec(part) ?? [];
    if (name !== undefined) entries.set(name, (value ?? "").trim());
  }
  return entries;
};

/** Extracts the top-level object literal from an expression like `{ ... }`, `defineConfig({ ... })`, `defineConfig(() => ({ ... }))`, or `mergeConfig(a, b)`. */
const configObjectOf = (expr: string): ReadonlyMap<string, string> | null => {
  const trimmed = expr.trim();
  if (trimmed === "") return new Map();

  if (trimmed.startsWith("{")) return objectEntries(trimmed, 0);

  // `mergeConfig(base, override)` -> check arguments from right to left for a config object with `test` (or any object).
  const merge = /^mergeConfig\s*\(/.exec(trimmed);
  if (merge) {
    const args = partsOf(trimmed, merge[0].length - 1);
    if (!args) return null;
    const parsed = args.map(configObjectOf).filter((o): o is ReadonlyMap<string, string> => o !== null);
    if (parsed.length === 0) return null;
    const merged = new Map<string, string>();
    for (const obj of parsed) for (const [k, v] of obj) merged.set(k, v);
    return merged;
  }

  // `defineConfig(...)` / `defineProject(...)`
  const define = /^(?:defineConfig|defineProject)\s*\(/.exec(trimmed);
  if (define) {
    const args = partsOf(trimmed, define[0].length - 1);
    return args && args.length > 0 ? configObjectOf(args[0]!) : null;
  }

  // Arrow function: `(async)? (...) => ({ ... })` or `(...) => { ... return { ... }; }`
  const arrowObj = /^(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>\s*\(\s*\{/.exec(trimmed);
  if (arrowObj) return objectEntries(trimmed, arrowObj[0].length - 1);

  return null;
};

/** Extracts the default-exported config object from a config file's source text. */
const exportedConfigOf = (code: string): ReadonlyMap<string, string> | null => {
  if (code.trim() === "") return new Map();
  const exp = /^[ \t]*(?:export\s+default|module\.exports\s*=)\s*/m.exec(code);
  if (!exp) return null;
  return configObjectOf(code.slice(exp.index + exp[0].length));
};

/** Static string literal value, or null. */
const stringOf = (value: string): string | null => {
  const v = value.trim();
  if (/^(?:"[^"\\]*"|'[^'\\]*'|`[^`\\$]*`)$/.test(v)) return v.slice(1, -1);
  return null;
};

/** Converts picomatch/Vitest extglobs (`?(a|b)`, `@(a|b)`) into Bun.Glob brace syntax (`{a,b,}`, `{a,b}`). */
const withBraces = (pattern: string): string => {
  let out = pattern;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/([?@])\(([^()]*)\)/g, (_, kind: string, body: string) => `{${body.replaceAll("|", ",")}${kind === "?" ? "," : ""}}`);
  }
  return out;
};

/** Converts a Vitest glob pattern into Bun.Glob syntax; returns null when it has no safe equivalent. */
const toBunPattern = (pattern: string): string | null => {
  const glob = withBraces(pattern.replace(/^(?:<rootDir>\/|\.\/)+/, ""));
  if (/^(?:[!/]|\.\.\/)|[()<>\\]|\$\{/.test(glob)) return null;
  return glob;
};

/** Parses a glob array literal, expanding `...configDefaults.{include,exclude}` / `...default{Include,Exclude}`. */
const globsOf = (
  value: string,
  spreadNames: ReadonlyArray<string>,
  spreadDefaults: ReadonlyArray<string>,
): Array<string> | null => {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[")) return null;
  const parts = partsOf(trimmed, 0);
  if (!parts) return null;
  const globs: Array<string> = [];
  for (const part of parts) {
    if (part.startsWith("...")) {
      const target = part.slice(3).trim();
      if (spreadNames.includes(target)) {
        globs.push(...spreadDefaults);
        continue;
      }
      return null;
    }
    const str = stringOf(part);
    if (str === null) return null;
    const bunGlob = toBunPattern(str);
    if (bunGlob === null) return null;
    globs.push(bunGlob);
  }
  return globs;
};

const matches = (globs: ReadonlyArray<string>, file: string): boolean =>
  globs.some((g) => new Bun.Glob(g).match(file));

const isExcluded = (globs: ReadonlyArray<string>, file: string): boolean =>
  globs.length > 0 &&
  file.split("/").some((_, i, parts) => matches(globs, parts.slice(0, i + 1).join("/")));

const joinBase = (base: string, sub: string): string => {
  const joined = Path.posix.normalize(base ? `${base}/${sub}` : sub).replace(/^\.\//, "").replace(/\/+$/, "");
  return joined === "." ? "" : joined;
};

interface ResolvedScope {
  readonly baseDir: string;
  /** `null` means Vitest's default `isVitestTestFile`. */
  readonly include: ReadonlyArray<string> | null;
  readonly chosen: boolean;
  readonly exclude: ReadonlyArray<string>;
}

const matchInScope = (allFiles: ReadonlyArray<string>, scope: ResolvedScope): Array<string> => {
  const prefix = scope.baseDir === "" ? "" : `${scope.baseDir}/`;
  const out: Array<string> = [];
  for (const file of allFiles) {
    if (prefix !== "" && !file.startsWith(prefix)) continue;
    const rel = prefix === "" ? file : file.slice(prefix.length);
    const included = scope.include !== null ? matches(scope.include, rel) : isVitestTestFile(rel);
    if (included && !isExcluded(scope.exclude, rel)) out.push(file);
  }
  return out;
};

const findConfigInDir = (allFiles: ReadonlyArray<string>, dir: string): string | undefined => {
  const inDir = (f: string) => (dir === "" ? !f.includes("/") : Path.posix.dirname(f) === dir);
  return (
    allFiles.find((f) => inDir(f) && VITEST_CONFIG.test(Path.posix.basename(f))) ??
    allFiles.find((f) => inDir(f) && VITE_CONFIG.test(Path.posix.basename(f)))
  );
};

const readFile = (rootDir: string, rel: string): string => {
  try {
    return Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
  } catch {
    return "";
  }
};

const resolveScope = (
  configObj: ReadonlyMap<string, string> | null,
  configDir: string,
  inherited?: ResolvedScope,
): ResolvedScope => {
  const rootStr = configObj?.has("root") ? stringOf(configObj.get("root")!) : null;
  let baseDir = rootStr !== null ? joinBase(configDir, rootStr) : (inherited?.baseDir ?? configDir);

  const testVal = configObj?.get("test");
  const testObj = testVal !== undefined && testVal.startsWith("{") ? objectEntries(testVal, 0) : null;

  const dirStr = testObj?.has("dir") ? stringOf(testObj.get("dir")!) : null;
  if (dirStr !== null) baseDir = joinBase(baseDir, dirStr);

  let include: ReadonlyArray<string> | null = inherited?.include ?? null;
  let chosen = inherited?.chosen ?? false;
  if (testObj?.has("include")) {
    const parsed = globsOf(testObj.get("include")!, ["configDefaults.include", "defaultInclude"], [DEFAULT_INCLUDE_GLOB]);
    if (parsed !== null) {
      include = parsed;
      chosen = true;
    } else {
      include = null;
      chosen = false;
    }
  }

  let exclude: ReadonlyArray<string> = inherited?.exclude ?? DEFAULT_EXCLUDE;
  if (testObj?.has("exclude")) {
    const parsed = globsOf(testObj.get("exclude")!, ["configDefaults.exclude", "defaultExclude"], DEFAULT_EXCLUDE);
    if (parsed !== null) {
      exclude = parsed.map((g) => g.replace(/\/$/, ""));
    }
  }

  return { baseDir, include, chosen, exclude };
};

/** Evaluates `test.projects` entries (inline objects, config paths, or directory globs); returns null if unreadable. */
const evalProjects = (
  rootDir: string,
  allFiles: ReadonlyArray<string>,
  projectsExpr: string,
  parentScope: ResolvedScope,
): VitestFiles | null => {
  const trimmed = projectsExpr.trim();
  if (!trimmed.startsWith("[")) return null;
  const parts = partsOf(trimmed, 0);
  if (!parts || parts.length === 0) return null;

  const found = new Set<string>();
  let chosen = false;

  const positivePatterns: Array<string> = [];
  const negatedPatterns: Array<string> = [];
  const inlineProjects: Array<ReadonlyMap<string, string>> = [];

  for (const part of parts) {
    const str = stringOf(part);
    if (str !== null) {
      if (str.startsWith("!")) {
        const pat = toBunPattern(str.slice(1));
        if (pat === null) return null;
        negatedPatterns.push(pat.replace(/\/$/, ""));
      } else {
        const pat = toBunPattern(str);
        if (pat === null) return null;
        positivePatterns.push(pat.replace(/\/$/, ""));
      }
      continue;
    }
    const obj = configObjectOf(part);
    if (obj !== null) {
      inlineProjects.push(obj);
      continue;
    }
    // Unreadable project entry (variable, spread, function call) -> fall back to root scope.
    return null;
  }

  for (const inline of inlineProjects) {
    const extendsRoot = inline.get("extends") === "true";
    const scope = resolveScope(inline, parentScope.baseDir, extendsRoot ? parentScope : undefined);
    if (scope.chosen) chosen = true;
    for (const f of matchInScope(allFiles, scope)) found.add(f);
  }

  if (positivePatterns.length > 0) {
    const isNegated = (p: string) => negatedPatterns.length > 0 && matches(negatedPatterns, p);

    // Collect all unique directories present in `allFiles`.
    const allDirs = new Set<string>();
    for (const f of allFiles) {
      let d = Path.posix.dirname(f);
      while (d !== "." && d !== "") {
        allDirs.add(d);
        d = Path.posix.dirname(d);
      }
    }

    const handledDirs = new Set<string>();
    for (const pat of positivePatterns) {
      const glob = new Bun.Glob(pat);
      const isConfigFilePat = /\.[cm]?[jt]s$/.test(pat);
      if (isConfigFilePat) {
        for (const f of allFiles) {
          if (!glob.match(f) || isNegated(f)) continue;
          const dir = Path.posix.dirname(f);
          const normDir = dir === "." ? "" : dir;
          const cfg = exportedConfigOf(readFile(rootDir, f));
          const scope = resolveScope(cfg, normDir);
          if (scope.chosen) chosen = true;
          for (const m of matchInScope(allFiles, scope)) found.add(m);
        }
      } else {
        for (const dir of allDirs) {
          if (handledDirs.has(dir) || !glob.match(dir) || isNegated(dir)) continue;
          handledDirs.add(dir);
          const cfgFile = findConfigInDir(allFiles, dir);
          const cfg = cfgFile ? exportedConfigOf(readFile(rootDir, cfgFile)) : null;
          const scope = resolveScope(cfg, dir);
          if (scope.chosen) chosen = true;
          for (const m of matchInScope(allFiles, scope)) found.add(m);
        }
      }
    }
  }

  return { files: [...found].sort(), chosen };
};

/**
 * The test files Vitest would run in `rootDir`, following its default `include` and `exclude`
 * unless `vitest.config.*` or `vite.config.*` overrides them.
 */
export const vitestTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): VitestFiles => {
  const configFile = findConfigInDir(allFiles, "");
  if (!configFile) {
    return {
      files: allFiles.filter((f) => isVitestTestFile(f) && !isExcluded(DEFAULT_EXCLUDE, f)),
      chosen: false,
    };
  }

  const configObj = exportedConfigOf(readFile(rootDir, configFile));
  const rootScope = resolveScope(configObj, "");

  const testVal = configObj?.get("test");
  const testObj = testVal !== undefined && testVal.startsWith("{") ? objectEntries(testVal, 0) : null;
  const projectsExpr = testObj?.get("projects");
  if (projectsExpr !== undefined) {
    const projectResult = evalProjects(rootDir, allFiles, projectsExpr, rootScope);
    if (projectResult !== null) return projectResult;
  }

  return {
    files: matchInScope(allFiles, rootScope),
    chosen: rootScope.chosen,
  };
};
