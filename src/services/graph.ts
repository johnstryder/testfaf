import * as Fs from "node:fs";
import { builtinModules } from "node:module";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { RunnerKind } from "../schema.ts";
import { walkFiles } from "./detector.ts";
import { WHOLE_PROJECT } from "./rstest.ts";
import { storybookConfigDirs } from "./storybook.ts";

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

  /**
   * The **boundary tests** of a suite: tests that may reach the code over a process or network
   * boundary, which no import shows. Every Playwright or Cypress test and Maestro flow; a JS/TS or Python test that uses the
   * network itself or through a helper only tests use; and any test marked `@testfaf-boundary`
   * (directly or in such a helper). A pass of one may depend on something outside the workspace.
   */
  readonly boundaryTests: (opts: {
    readonly rootDir: string;
    readonly runner: RunnerKind;
    readonly allTests: ReadonlyArray<string>;
  }) => Effect.Effect<Array<string>>;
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
  ".cts",
  ".cjs",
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

/**
 * Runners whose tests reach the code through JS/TS imports, which is all the graph can read.
 * Not Deno: it type-checks its tests, and the graph does not see `import type`.
 */
export const GRAPH_RUNNERS = new Set<RunnerKind>(["bun", "vitest", "jest", "node-test", "rstest"]);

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
    "\\brequire\\.context\\b", // Rspack and webpack: every file in a folder
    "\\bwebpackContext\\b",
  ].join("|"),
);
const UNTRACEABLE_MODULES =
  /^(?:node:)?(?:fs|fs\/promises|child_process|worker_threads|cluster|module|vm)$|^(?:fs-extra|glob|fast-glob|globby|tinyglobby|execa|cross-spawn|zx)$/;

/** Marks a file whose tests cross a boundary testfaf cannot see, e.g. a server started elsewhere. */
const BOUNDARY_PRAGMA = /@testfaf-boundary\b/;
/** Calls that leave the process: a test using one may reach the code over HTTP, not imports. */
const NETWORK_CALL =
  /\bfetch\s*\(|\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest)\b|\b(?:Bun\.(?:connect|udpSocket)|Deno\.connect(?:Tls)?)\b|["'`]https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\b/;
const NETWORK_MODULES =
  /^(?:node:)?(?:http|https|http2|net|tls|dgram)$|^(?:undici|axios|supertest|superagent|got|ky|node-fetch|cross-fetch|isomorphic-fetch|ws|socket\.io-client|graphql-request|@grpc\/grpc-js|@playwright\/test|playwright|puppeteer|webdriverio)$/;
const PY_NETWORK =
  /^\s*(?:from|import)\s+(?:requests|httpx|aiohttp|urllib3|urllib\.request|http\.client|websockets?|websocket|grpc|playwright|selenium)\b|["']https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b/m;

/** Module paths passed to test helpers such as `vi.mock("./a")`. */
const HELPER_SPEC = /\b(?:mock|doMock|mockRequire|doMockRequire|requireMock|importMock|requireActual|importActual)\s*(?:<[^>]*>)?\(\s*["']([^"']+)["']/g;

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

interface ParsedFile {
  readonly specs: ReadonlyArray<string>;
  readonly untraceable: boolean;
  /** Uses the network. */
  readonly network: boolean;
  /** Marked `@testfaf-boundary` by its author. */
  readonly marked: boolean;
}

/** Throws on a syntax error, which the caller treats as "cannot tell". */
const parseCode = (relFile: string, content: string): ParsedFile => {
  const transpiler = /\.[cm]?ts$/.test(relFile) ? transpilers.ts : transpilers.tsx;
  const imports = transpiler.scanImports(content).map((i) => i.path);
  return {
    specs: [...imports, ...[...content.matchAll(HELPER_SPEC)].map((m) => m[1]!)],
    untraceable: UNTRACEABLE.test(content),
    network: NETWORK_CALL.test(content) || imports.some((i) => NETWORK_MODULES.test(i)),
    marked: BOUNDARY_PRAGMA.test(content),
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
    return { specs: [], untraceable: true, network: false, marked: false };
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

interface ImportGraph {
  readonly allFiles: ReadonlyArray<string>;
  readonly allFileSet: ReadonlySet<string>;
  /** targetFile -> files that import it */
  readonly importers: ReadonlyMap<string, ReadonlySet<string>>;
  /** file -> files it imports */
  readonly imports: ReadonlyMap<string, ReadonlySet<string>>;
  /** Files that may depend on something the graph cannot see. */
  readonly unclear: ReadonlySet<string>;
  /** Files that use the network. */
  readonly network: ReadonlySet<string>;
  /** Files marked `@testfaf-boundary`. */
  readonly marked: ReadonlySet<string>;
}

const buildGraph = (rootDir: string, allFiles: ReadonlyArray<string> = walkFiles(rootDir)): ImportGraph => {
  const allFileSet = new Set(allFiles);
  const importers = new Map<string, Set<string>>();
  const imports = new Map<string, Set<string>>();
  const unclear = new Set<string>();
  const network = new Set<string>();
  const marked = new Set<string>();
  const external = installedPackages(rootDir, allFiles);
  for (const rel of allFiles) {
    if (!CODE_FILE.test(rel)) continue;
    const parsed = readCode(Path.join(rootDir, rel));
    if (parsed.untraceable) unclear.add(rel);
    if (parsed.network) network.add(rel);
    if (parsed.marked) marked.add(rel);
    for (const spec of parsed.specs) {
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
      let out = imports.get(rel);
      if (!out) imports.set(rel, (out = new Set()));
      out.add(target);
    }
  }
  return { allFiles, allFileSet, importers, imports, unclear, network, marked };
};

/** Every file that imports one of `roots`, directly or not, and the roots themselves. */
const dependentsIn = (graph: ImportGraph, roots: Iterable<string>): Set<string> => {
  const seen = new Set<string>(roots);
  // A Set keeps visiting entries added while it is being iterated.
  for (const file of seen) for (const importer of graph.importers.get(file) ?? []) seen.add(importer);
  return seen;
};

/**
 * Tests that reach a file marked `@testfaf-boundary`, or a network-using file which is a test or
 * only serves tests. A file the app itself uses (reached from a non-test file nothing imports)
 * is app code: its tests mock the network as often as not, and counting them would make every
 * source change run them.
 */
const jsBoundaryTests = (graph: ImportGraph, allTests: ReadonlyArray<string>): Array<string> => {
  if (graph.network.size === 0 && graph.marked.size === 0) return [];
  const testSet = new Set(allTests);
  // Any of them may be a test that only rstest knows of.
  if (testSet.has(WHOLE_PROJECT)) return [WHOLE_PROJECT];
  const appCode = new Set<string>();
  for (const f of graph.allFiles) {
    if (CODE_FILE.test(f) && !testSet.has(f) && !graph.importers.has(f)) appCode.add(f);
  }
  for (const f of appCode) for (const target of graph.imports.get(f) ?? []) if (!testSet.has(target)) appCode.add(target);
  const seeds = [...graph.network].filter((f) => testSet.has(f) || !appCode.has(f));
  const reached = dependentsIn(graph, [...seeds, ...graph.marked]);
  return allTests.filter((t) => reached.has(t));
};

/** Python tests that use the network, or sit under a `conftest.py` that does. */
const pyBoundaryTests = (rootDir: string, allTests: ReadonlyArray<string>): Array<string> => {
  const read = (rel: string) => {
    try {
      return Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
    } catch {
      return "";
    }
  };
  const crosses = (text: string) => PY_NETWORK.test(text) || BOUNDARY_PRAGMA.test(text);
  const conftestDirs = walkFiles(rootDir)
    .filter((f) => Path.posix.basename(f) === "conftest.py" && crosses(read(f)))
    .map((f) => Path.posix.dirname(f));
  return allTests.filter(
    (t) => crosses(read(t)) || conftestDirs.some((d) => d === "." || t.startsWith(`${d}/`)),
  );
};

/** Tests of any other runner marked `@testfaf-boundary`. */
const markedTests = (rootDir: string, allTests: ReadonlyArray<string>): Array<string> =>
  allTests.filter((t) => {
    try {
      return BOUNDARY_PRAGMA.test(Fs.readFileSync(Path.join(rootDir, t), "utf-8"));
    } catch {
      return false;
    }
  });

const boundaryTestsSync = (
  rootDir: string,
  runner: RunnerKind,
  allTests: ReadonlyArray<string>,
): Array<string> => {
  if (runner === "playwright" || runner === "cypress" || runner === "maestro") return [...allTests];
  if (GRAPH_RUNNERS.has(runner) || runner === "deno") return jsBoundaryTests(buildGraph(rootDir), allTests);
  if (runner === "pytest") return pyBoundaryTests(rootDir, allTests);
  return markedTests(rootDir, allTests);
};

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
  const present = new Set(allFiles);
  // Storybook loads its config folder (preview.ts and the like) before every story.
  const storybookDirs = storybookConfigDirs(rootDir, allFiles);
  const loadedByRunner = (f: string) => LOADED_BY_RUNNER.test(f) || storybookDirs.some((d) => f.startsWith(`${d}/`));
  for (const file of changedFiles) {
    if (GLOBAL_INVALIDATORS.has(Path.posix.basename(file)) || loadedByRunner(file)) {
      return everything(`Project-wide file changed (${file})`);
    }
    if (!present.has(file)) return everything(`${file} was deleted or is not traced`);
  }

  const graph = buildGraph(rootDir, allFiles);
  const testSet = new Set(allTests);
  const configLoaded = configLoadedFiles(rootDir, graph.allFiles, graph.allFileSet);
  for (const file of changedFiles) {
    const reached = dependentsIn(graph, [file]);
    if (![...reached].some((f) => testSet.has(f))) {
      return everything(`No test imports ${file}, so its effect is unclear`);
    }
    // A config file, or a setup file it names, runs before every test, even if a test imports it too.
    const entry = [...reached].find(
      (f) => !testSet.has(f) && (loadedByRunner(f) || CONFIG_FILE.test(f) || configLoaded.has(f)),
    );
    if (entry) return everything(`${file} is used by ${entry}, which the test config loads`);
  }

  // A test the graph cannot read (Button.stories.svelte) may import anything.
  const unreadable = allTests.filter((t) => !CODE_FILE.test(t));
  const affected = dependentsIn(graph, [...changedFiles, ...graph.unclear, ...unreadable]);
  // A boundary test may reach any source file over the network, so it runs for any source change.
  const boundary = changedFiles.some((f) => !testSet.has(f))
    ? jsBoundaryTests(graph, allTests).filter((t) => !affected.has(t))
    : [];
  for (const t of boundary) affected.add(t);
  const selected = allTests.filter((t) => affected.has(t));
  return {
    selected,
    reason:
      `Selected ${selected.length}/${allTests.length} tests from ${changedFiles.length} changed file(s)` +
      (boundary.length > 0
        ? `, including ${boundary.length} boundary test(s) that may reach the change over the network`
        : ""),
  };
};

const CONFIG_LOADER_KEYS = new Set([
  "setupFiles",
  "setupFilesAfterEnv",
  "globalSetup",
  "globalTeardown",
  "preload",
]);

const JSON_MOCHA_LOADER_KEYS = new Set([...CONFIG_LOADER_KEYS, "require"]);

const resolveConfigPath = (
  cfgPath: string,
  raw: string,
  allFileSet: ReadonlySet<string>,
): string | null => {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^<rootDir>\//, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("://")) return null;
  return resolveSpec(cfgPath, cleaned, allFileSet);
};

const extractJsonConfigPaths = (
  value: unknown,
  keys: ReadonlySet<string>,
  out: Array<string>,
): void => {
  if (Array.isArray(value)) {
    for (const item of value) extractJsonConfigPaths(item, keys, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value)) {
    if (keys.has(k)) {
      if (typeof v === "string") {
        out.push(v);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === "string") out.push(item);
        }
      }
    } else {
      extractJsonConfigPaths(v, keys, out);
    }
  }
};

const extractScriptConfigPaths = (scripts: unknown, out: Array<string>): void => {
  if (!scripts || typeof scripts !== "object") return;
  const flagRe = /(?:--(?:preload|require|import|setupFiles)|-r)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s"'`]+))/g;
  for (const cmd of Object.values(scripts)) {
    if (typeof cmd !== "string") continue;
    for (const m of cmd.matchAll(flagRe)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (spec) out.push(spec);
    }
  }
};

const stripConfigComments = (content: string, isToml: boolean): string => {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < content.length) {
        const c = content[i]!;
        out += c;
        i++;
        if (c === "\\" && i < content.length) {
          out += content[i]!;
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if ((ch === "/" && content[i + 1] === "/") || (isToml && ch === "#")) {
      while (i < content.length && content[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (!isToml && ch === "/" && content[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) {
        out += content[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < content.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

const readStringLiteral = (text: string, start: number): { value: string | null; end: number } => {
  const quote = text[start]!;
  let value = "";
  let i = start + 1;
  let interpolated = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      value += text[i + 1]!;
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && text[i + 1] === "{") {
      interpolated = true;
    }
    if (ch === quote) {
      return { value: interpolated ? null : value, end: i + 1 };
    }
    value += ch;
    i++;
  }
  return { value: null, end: i };
};

const extractPathsFromExpr = (expr: string, out: Array<string>): void => {
  const strings: Array<string> = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const { value, end } = readStringLiteral(expr, i);
      if (value !== null) strings.push(value);
      i = end;
    } else {
      i++;
    }
  }
  if (strings.length === 0) return;
  if (strings.length > 1 && /\b(?:resolve|join)\s*\(/.test(expr) && !expr.includes("?")) {
    out.push(strings.join("/"));
  } else {
    for (const s of strings) out.push(s);
  }
};

const extractTextConfigPaths = (content: string, isToml: boolean): Array<string> => {
  const stripped = stripConfigComments(content, isToml);
  const out: Array<string> = [];
  const keyRe =
    /(?:^|[\s,{.])(?:"(setupFiles|setupFilesAfterEnv|globalSetup|globalTeardown|preload)"|'(setupFiles|setupFilesAfterEnv|globalSetup|globalTeardown|preload)'|(setupFiles|setupFilesAfterEnv|globalSetup|globalTeardown|preload))\s*[:=]\s*/gm;
  for (const m of stripped.matchAll(keyRe)) {
    const pos = (m.index ?? 0) + m[0].length;
    if (pos >= stripped.length) continue;
    const ch = stripped[pos]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const { value } = readStringLiteral(stripped, pos);
      if (value !== null) out.push(value);
    } else if (ch === "[") {
      let depth = 1;
      let paren = 0;
      let brace = 0;
      let elemStart = pos + 1;
      let i = pos + 1;
      while (i < stripped.length && depth > 0) {
        const c = stripped[i]!;
        if (c === '"' || c === "'" || c === "`") {
          i = readStringLiteral(stripped, i).end;
          continue;
        }
        if (c === "[") depth++;
        else if (c === "]") {
          depth--;
          if (depth === 0) {
            extractPathsFromExpr(stripped.slice(elemStart, i), out);
            break;
          }
        } else if (c === "(") paren++;
        else if (c === ")") paren = Math.max(0, paren - 1);
        else if (c === "{") brace++;
        else if (c === "}") brace = Math.max(0, brace - 1);
        else if (c === "," && depth === 1 && paren === 0 && brace === 0) {
          extractPathsFromExpr(stripped.slice(elemStart, i), out);
          elemStart = i + 1;
        }
        i++;
      }
    } else {
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      let i = pos;
      while (i < stripped.length) {
        const c = stripped[i]!;
        if (c === '"' || c === "'" || c === "`") {
          i = readStringLiteral(stripped, i).end;
          continue;
        }
        if (c === "(") paren++;
        else if (c === ")") paren = Math.max(0, paren - 1);
        else if (c === "[") bracket++;
        else if (c === "]") {
          if (bracket === 0) break;
          bracket--;
        } else if (c === "{") brace++;
        else if (c === "}") {
          if (brace === 0) break;
          brace--;
        } else if (paren === 0 && bracket === 0 && brace === 0 && (c === "," || c === ";" || c === "\n")) {
          break;
        }
        i++;
      }
      extractPathsFromExpr(stripped.slice(pos, i), out);
    }
  }
  return out;
};

/** Files explicitly loaded by test configs (e.g. `setupFiles`, `globalSetup`, `preload`), resolved from each config's directory. */
const configLoadedFiles = (
  rootDir: string,
  allFiles: ReadonlyArray<string>,
  allFileSet: ReadonlySet<string>,
): ReadonlySet<string> => {
  const loaded = new Set<string>();
  const addPaths = (cfgPath: string, rawPaths: ReadonlyArray<string>) => {
    for (const raw of rawPaths) {
      const resolved = resolveConfigPath(cfgPath, raw, allFileSet);
      if (resolved) loaded.add(resolved);
    }
  };

  for (const f of allFiles) {
    if (Path.posix.basename(f) === "package.json") {
      const pkg = readJson(Path.join(rootDir, f));
      const rawPaths: Array<string> = [];
      extractJsonConfigPaths([pkg.jest, pkg.vitest, pkg.rstest], CONFIG_LOADER_KEYS, rawPaths);
      extractJsonConfigPaths([pkg.mocha, pkg.ava], JSON_MOCHA_LOADER_KEYS, rawPaths);
      extractScriptConfigPaths(pkg.scripts, rawPaths);
      addPaths(f, rawPaths);
    } else if (CONFIG_FILE.test(f)) {
      let content: string;
      try {
        content = Fs.readFileSync(Path.join(rootDir, f), "utf-8");
      } catch {
        continue;
      }
      const rawPaths: Array<string> = [];
      if (f.endsWith(".json")) {
        try {
          const parsed = JSON.parse(content) as unknown;
          const keys = Path.posix.basename(f).startsWith(".mocharc") ? JSON_MOCHA_LOADER_KEYS : CONFIG_LOADER_KEYS;
          extractJsonConfigPaths(parsed, keys, rawPaths);
        } catch {
          rawPaths.push(...extractTextConfigPaths(content, false));
        }
      } else {
        rawPaths.push(...extractTextConfigPaths(content, f.endsWith(".toml")));
      }
      addPaths(f, rawPaths);
    }
  }
  return loaded;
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
  if (seedFiles.includes(WHOLE_PROJECT)) return walkFiles(rootDir);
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
  boundaryTests: ({ rootDir, runner, allTests }) => Effect.sync(() => boundaryTestsSync(rootDir, runner, allTests)),
});
