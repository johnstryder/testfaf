import * as Fs from "node:fs";
import { builtinModules } from "node:module";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { RunnerKind } from "../schema.ts";
import { walkFiles } from "./detector.ts";

export interface DependencyGraphService {
  /**
   * Selects the tests that `changedFiles` can affect. A test is only left out when
   * the import graph shows the change cannot reach it; when that is unclear, it runs.
   */
  readonly selectAffectedTests: (opts: {
    readonly rootDir: string;
    readonly runner: RunnerKind;
    readonly allTests: ReadonlyArray<string>;
    readonly changedFiles: ReadonlyArray<string>;
  }) => Effect.Effect<{
    readonly selected: Array<string>;
    readonly reason: string;
  }>;
}

export class DependencyGraph extends Context.Service<
  DependencyGraph,
  DependencyGraphService
>()("DependencyGraph") {}

const GLOBAL_INVALIDATORS = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "tsconfig.json",
  "vitest.config.ts",
  "vitest.config.js",
  "playwright.config.ts",
  "jest.config.ts",
  "jest.config.js",
]);

const EXT_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".mjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

const extractImports = (relFile: string, content: string): Array<string> => {
  const specs: Array<string> = [];

  if (/\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(relFile)) {
    const jsRe =
      /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;
    for (const m of content.matchAll(jsRe)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (spec && spec.startsWith(".")) specs.push(spec);
    }
  } else if (relFile.endsWith(".py")) {
    const pyRe = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm;
    for (const m of content.matchAll(pyRe)) {
      const mod = m[1] ?? m[2];
      if (mod) specs.push(mod);
    }
  }

  return specs;
};

const resolveSpec = (
  fromRel: string,
  spec: string,
  allFileSet: ReadonlySet<string>,
): string | null => {
  const fromDir = Path.posix.dirname(fromRel);
  const stripped = spec.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const bases = [
    Path.posix.normalize(Path.posix.join(fromDir, spec)),
    Path.posix.normalize(Path.posix.join(fromDir, stripped)),
  ];
  for (const base of bases) {
    for (const ext of EXT_CANDIDATES) {
      const cand = `${base}${ext}`;
      if (allFileSet.has(cand)) return cand;
    }
  }
  return null;
};

const CODE_FILE = /\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/;

/** Imported files that import nothing themselves, so the graph need not read them. */
const LEAF_FILE = /\.(?:json|css|scss|sass|less|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|txt|wasm)$/i;

/** Files where a runner's config (and so its setup files) can be written. */
const CONFIG_FILE =
  /(?:^|\/)(?:[^/]*\.config\.(?:[cm]?[jt]s|json)|vitest\.(?:workspace|projects)\.(?:[cm]?[jt]s|json)|bunfig\.toml|\.[^/]*rc(?:\.(?:json|[cm]?js|ya?ml))?)$/;

/** Runners whose tests reach the code through JS/TS imports, which is all the graph can read. */
export const GRAPH_RUNNERS = new Set<RunnerKind>(["bun", "vitest", "jest", "node-test"]);

/** Files that test runners load by themselves, without any import. */
const LOADED_BY_RUNNER =
  /(?:^|\/)(?:\.[^/]+|__mocks__\/.*|__snapshots__\/.*|[^/]*\.config\.[cm]?[jt]s|[^/]*\.snap|bunfig\.toml)$/;

/** Ways to reach another file that leave no import to follow. */
const UNTRACEABLE = new RegExp(
  [
    "\\b(?:import|require)\\s*\\(\\s*[^\\s\"')]", // import(variable)
    "\\bimport\\.meta\\.(?:dir|dirname|file|filename|path|url|glob|resolve|require)\\b",
    "\\b__(?:dirname|filename)\\b",
    "\\bprocess\\.cwd\\b",
    "\\bBun\\.(?:file|spawn|spawnSync|Glob|build|\\$)",
    "\\bnew\\s+Worker\\b",
    "\\bcreateRequire\\b",
  ].join("|"),
);
const UNTRACEABLE_MODULES =
  /^(?:node:)?(?:fs|fs\/promises|child_process|worker_threads|cluster|module|vm)$|^(?:fs-extra|glob|fast-glob|globby|tinyglobby|execa|cross-spawn|zx)$/;

/** Module paths passed to test helpers such as `vi.mock("./a")`. */
const HELPER_SPEC = /\b(?:mock|doMock|requireActual|importActual)\s*(?:<[^>]*>)?\(\s*["']([^"']+)["']/g;

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

interface ParsedFile {
  readonly specs: ReadonlyArray<string>;
  readonly untraceable: boolean;
}

/** Throws on a syntax error, which the caller treats as "cannot tell". */
const parseCode = (relFile: string, content: string): ParsedFile => {
  const transpiler = /\.[cm]?ts$/.test(relFile) ? transpilers.ts : transpilers.tsx;
  return {
    specs: [
      ...transpiler.scanImports(content).map((i) => i.path),
      ...[...content.matchAll(HELPER_SPEC)].map((m) => m[1]!),
    ],
    untraceable: UNTRACEABLE.test(content),
  };
};

const parseCache = new Map<string, ParsedFile>();
const MAX_PARSE_CACHE_ENTRIES = 120_000;

const readCode = (absPath: string): ParsedFile => {
  try {
    const st = Fs.statSync(absPath);
    const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = parseCache.get(key);
    if (hit) return hit;
    const parsed = parseCode(absPath, Fs.readFileSync(absPath, "utf-8"));
    if (parseCache.size >= MAX_PARSE_CACHE_ENTRIES) parseCache.clear();
    parseCache.set(key, parsed);
    return parsed;
  } catch {
    return { specs: [], untraceable: true };
  }
};

const BUILTINS = new Set(builtinModules);

const readJson = (path: string): Record<string, unknown> => {
  try {
    return JSON.parse(Fs.readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** Packages that certainly come from the registry, not from this repo. */
const installedPackages = (rootDir: string, files: ReadonlyArray<string>): ReadonlySet<string> => {
  const external = new Set<string>();
  const local = new Set<string>();
  for (const file of files) {
    if (Path.posix.basename(file) !== "package.json") continue;
    const pkg = readJson(Path.join(rootDir, file));
    if (typeof pkg.name === "string") local.add(pkg.name);
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries((pkg[field] as Record<string, unknown>) ?? {})) {
        if (/^(?:workspace|file|link|portal):/.test(String(version))) local.add(name);
        else external.add(name);
      }
    }
  }
  for (const name of local) external.delete(name);
  return external;
};

const packageName = (spec: string): string =>
  spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

const selectAffectedSync = (
  rootDir: string,
  runner: RunnerKind,
  allTests: ReadonlyArray<string>,
  changedFiles: ReadonlyArray<string>,
): { selected: Array<string>; reason: string } => {
  const everything = (reason: string) => ({
    selected: [...allTests],
    reason: `${reason}; running all tests`,
  });

  if (changedFiles.length === 0) return { selected: [], reason: "Nothing changed since everything passed" };
  if (!GRAPH_RUNNERS.has(runner)) return everything(`Imports are not traced for ${runner}`);

  const allFiles = walkFiles(rootDir);
  const allFileSet = new Set(allFiles);
  for (const file of changedFiles) {
    if (GLOBAL_INVALIDATORS.has(Path.posix.basename(file)) || LOADED_BY_RUNNER.test(file)) {
      return everything(`Project-wide file changed (${file})`);
    }
    if (!allFileSet.has(file)) return everything(`${file} was deleted or is not traced`);
  }

  // targetFile -> files that import it
  const importers = new Map<string, Set<string>>();
  // Files that may depend on something the graph cannot see.
  const unclear = new Set<string>();
  const external = installedPackages(rootDir, allFiles);
  for (const rel of allFiles) {
    if (!CODE_FILE.test(rel)) continue;
    const { specs, untraceable } = readCode(Path.join(rootDir, rel));
    if (untraceable) unclear.add(rel);
    for (const spec of specs) {
      if (!spec.startsWith(".")) {
        const name = packageName(spec);
        const known =
          spec.startsWith("node:") || spec === "bun" || spec.startsWith("bun:") || BUILTINS.has(name) || external.has(name);
        if (!known || UNTRACEABLE_MODULES.test(spec)) unclear.add(rel);
        continue;
      }
      const target = resolveSpec(rel, spec, allFileSet);
      // A file the graph cannot read (.vue, .svelte, .mdx, ...) may import anything.
      if (!target || (!CODE_FILE.test(target) && !LEAF_FILE.test(target))) {
        unclear.add(rel);
        if (!target) continue;
      }
      let set = importers.get(target);
      if (!set) importers.set(target, (set = new Set()));
      set.add(rel);
    }
  }

  const dependents = (roots: Iterable<string>): Set<string> => {
    const seen = new Set<string>(roots);
    // A Set keeps visiting entries added while it is being iterated.
    for (const file of seen) for (const importer of importers.get(file) ?? []) seen.add(importer);
    return seen;
  };

  const testSet = new Set(allTests);
  const configText = configTexts(rootDir, allFiles);
  for (const file of changedFiles) {
    const reached = dependents([file]);
    if (![...reached].some((f) => testSet.has(f))) {
      return everything(`No test imports ${file}, so its effect is unclear`);
    }
    // A config file, or a setup file it names, runs before every test, even if a test imports it too.
    const entry = [...reached].find(
      (f) => !testSet.has(f) && (LOADED_BY_RUNNER.test(f) || CONFIG_FILE.test(f) || namedInConfig(configText, f)),
    );
    if (entry) return everything(`${file} is used by ${entry}, which the test config loads`);
  }

  const affected = dependents([...changedFiles, ...unclear]);
  const selected = allTests.filter((t) => affected.has(t));
  return {
    selected,
    reason: `Selected ${selected.length}/${allTests.length} tests from ${changedFiles.length} changed file(s)`,
  };
};

/** The text of every place a runner's config can name a file. */
const configTexts = (rootDir: string, files: ReadonlyArray<string>): Array<string> => {
  const texts: Array<string> = [];
  for (const f of files) {
    if (Path.posix.basename(f) === "package.json") {
      const { jest, vitest, mocha, ava, scripts } = readJson(Path.join(rootDir, f));
      texts.push(JSON.stringify([jest, vitest, mocha, ava, scripts]));
    } else if (CONFIG_FILE.test(f)) {
      try {
        texts.push(Fs.readFileSync(Path.join(rootDir, f), "utf-8"));
      } catch {
        // ignore
      }
    }
  }
  return texts;
};

/** Whether any config names `target`, e.g. `setupFiles: ["./test/setup.ts"]`. */
const namedInConfig = (texts: ReadonlyArray<string>, target: string): boolean => {
  const stem = Path.posix.basename(target).replace(CODE_FILE, "");
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`(?:^|[/"'\`\\s])${escaped}(?:\\.[cm]?[jt]sx?)?(?=$|["'\`\\s,;\\]])`, "m");
  return texts.some((t) => named.test(t));
};

const resolveSpecOnDisk = (
  rootDir: string,
  fromRel: string,
  spec: string,
): string | null => {
  const fromDir = Path.posix.dirname(fromRel);

  if (fromRel.endsWith(".py")) {
    const normalized = spec.replace(/^\.+/, "").replace(/\./g, "/");
    for (const cand of [
      `${normalized}.py`,
      `${normalized}/__init__.py`,
      Path.posix.normalize(Path.posix.join(fromDir, `${normalized}.py`)),
    ]) {
      if (Fs.existsSync(Path.join(rootDir, cand))) return cand;
    }
    return null;
  }

  const stripped = spec.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const bases = [
    Path.posix.normalize(Path.posix.join(fromDir, spec)),
    Path.posix.normalize(Path.posix.join(fromDir, stripped)),
  ];
  for (const base of bases) {
    if (base.startsWith("..")) continue;
    for (const ext of EXT_CANDIDATES) {
      const cand = `${base}${ext}`;
      const abs = Path.join(rootDir, cand);
      try {
        if (Fs.existsSync(abs) && Fs.statSync(abs).isFile()) return cand;
      } catch {
        // ignore
      }
    }
  }
  return null;
};

/**
 * Computes the minimal transitive import closure for a set of shard test files
 * (plus root config files) without walking tens of thousands of unrelated files.
 */
export const collectShardClosure = (
  rootDir: string,
  seedFiles: ReadonlyArray<string>,
): Array<string> => {
  const visited = new Set<string>();
  const queue: Array<string> = [];

  for (const cfg of ["package.json", "tsconfig.json", "bunfig.toml", "pyproject.toml"]) {
    if (Fs.existsSync(Path.join(rootDir, cfg))) {
      visited.add(cfg);
    }
  }

  for (const f of seedFiles) {
    const norm = Path.posix.normalize(f.replace(/\\/g, "/"));
    if (!visited.has(norm) && Fs.existsSync(Path.join(rootDir, norm))) {
      visited.add(norm);
      queue.push(norm);
    }
  }

  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (!/\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs|py)$/.test(rel)) continue;
    let content: string;
    try {
      content = Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
    } catch {
      continue;
    }
    for (const spec of extractImports(rel, content)) {
      const resolved = resolveSpecOnDisk(rootDir, rel, spec);
      if (resolved && !visited.has(resolved)) {
        visited.add(resolved);
        queue.push(resolved);
      }
    }
  }

  return Array.from(visited).sort();
};

export const DependencyGraphLive = Layer.succeed(DependencyGraph, {
  selectAffectedTests: ({ rootDir, runner, allTests, changedFiles }) =>
    Effect.sync(() => selectAffectedSync(rootDir, runner, allTests, changedFiles)),
});
