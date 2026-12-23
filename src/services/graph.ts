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
  "/index.mts",
  "/index.mjs",
];

const DECLARATION_FILE = /\.d\.[cm]?ts$/;

const resolveInSet = (
  rawPath: string,
  allFileSet: ReadonlySet<string>,
  opts?: { readonly skipDeclarations?: boolean },
): string | null => {
  const norm = Path.posix.normalize(rawPath.replace(/\\/g, "/")).replace(/^\.\//, "").replace(/\/+$/, "");
  if (norm === "" || norm === ".") {
    for (const cand of ["index.ts", "index.tsx", "index.js", "index.mts", "index.mjs"]) {
      if (allFileSet.has(cand)) return cand;
    }
    return null;
  }
  if (norm.startsWith("..")) return null;
  const stripped = norm.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const bases = stripped === norm ? [norm] : [norm, stripped];
  for (const base of bases) {
    for (const ext of EXT_CANDIDATES) {
      const cand = `${base}${ext}`;
      if (!allFileSet.has(cand)) continue;
      if (opts?.skipDeclarations && DECLARATION_FILE.test(cand)) continue;
      return cand;
    }
  }
  return null;
};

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
): string | null => resolveInSet(Path.posix.join(Path.posix.dirname(fromRel), spec), allFileSet);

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

const readJsonc = (path: string): Record<string, unknown> => {
  try {
    const parsed = Bun.JSONC.parse(Fs.readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly pkg: Record<string, unknown>;
}

/**
 * Scans every `package.json` in the repo to separate registry dependencies (`external`)
 * from local workspace packages (`workspacePackages`).
 */
const scanPackages = (
  rootDir: string,
  files: ReadonlyArray<string>,
): {
  readonly external: ReadonlySet<string>;
  readonly workspacePackages: ReadonlyMap<string, WorkspacePackage>;
} => {
  const external = new Set<string>();
  const local = new Set<string>();
  const workspacePackages = new Map<string, WorkspacePackage>();
  for (const file of files) {
    if (Path.posix.basename(file) !== "package.json") continue;
    const pkg = readJson(Path.join(rootDir, file));
    if (typeof pkg.name === "string") {
      local.add(pkg.name);
      const dir = Path.posix.dirname(file);
      const existing = workspacePackages.get(pkg.name);
      if (!existing || dir.split("/").length < existing.dir.split("/").length) {
        workspacePackages.set(pkg.name, { name: pkg.name, dir, pkg });
      }
    }
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries((pkg[field] as Record<string, unknown>) ?? {})) {
        if (/^(?:workspace|file|link|portal):/.test(String(version))) local.add(name);
        else external.add(name);
      }
    }
  }
  for (const name of local) external.delete(name);
  return { external, workspacePackages };
};

const packageName = (spec: string): string =>
  spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

const EXPORT_CONDITIONS = ["source", "development", "bun", "import", "module", "default", "node", "require", "types"];

const collectExportTargets = (value: unknown, out: Array<string> = []): Array<string> => {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out);
  } else if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const seen = new Set<string>();
    for (const key of EXPORT_CONDITIONS) {
      if (key in rec) {
        seen.add(key);
        collectExportTargets(rec[key], out);
      }
    }
    for (const [key, val] of Object.entries(rec)) {
      if (!seen.has(key)) collectExportTargets(val, out);
    }
  }
  return out;
};

const resolveWorkspacePackage = (
  spec: string,
  workspacePackages: ReadonlyMap<string, WorkspacePackage>,
  allFileSet: ReadonlySet<string>,
): string | null => {
  const pkgName = packageName(spec);
  const ws = workspacePackages.get(pkgName);
  if (!ws) return null;
  const subpath = spec === pkgName ? "." : `./${spec.slice(pkgName.length + 1)}`;
  const joinDir = (rel: string) => (ws.dir === "." ? rel : Path.posix.join(ws.dir, rel));

  if (ws.pkg.exports != null) {
    let candidates: Array<string> = [];
    if (typeof ws.pkg.exports === "string" || Array.isArray(ws.pkg.exports)) {
      if (subpath === ".") candidates = collectExportTargets(ws.pkg.exports);
    } else if (typeof ws.pkg.exports === "object") {
      const exportsObj = ws.pkg.exports as Record<string, unknown>;
      const keys = Object.keys(exportsObj);
      const isSubpathMap = keys.some((k) => k.startsWith("."));
      if (!isSubpathMap) {
        if (subpath === ".") candidates = collectExportTargets(exportsObj);
      } else if (subpath in exportsObj) {
        candidates = collectExportTargets(exportsObj[subpath]);
      } else {
        const patterns = keys
          .filter((k) => k.includes("*"))
          .map((k) => {
            const star = k.indexOf("*");
            return { key: k, prefix: k.slice(0, star), suffix: k.slice(star + 1) };
          })
          .filter(
            (p) =>
              subpath.startsWith(p.prefix) &&
              subpath.endsWith(p.suffix) &&
              subpath.length >= p.prefix.length + p.suffix.length,
          )
          .sort((a, b) => b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length);
        for (const p of patterns) {
          const mid = subpath.slice(p.prefix.length, subpath.length - p.suffix.length);
          for (const target of collectExportTargets(exportsObj[p.key])) {
            candidates.push(target.replaceAll("*", mid));
          }
        }
      }
    }
    for (const cand of candidates) {
      const hit = resolveInSet(joinDir(cand), allFileSet, { skipDeclarations: true });
      if (hit) return hit;
    }
  }

  if (subpath === ".") {
    for (const field of ["source", "module", "main", "types", "typings"]) {
      const val = ws.pkg[field];
      if (typeof val !== "string") continue;
      const hit = resolveInSet(joinDir(val), allFileSet, { skipDeclarations: true });
      if (hit) return hit;
    }
  } else if (ws.pkg.exports == null) {
    const hit = resolveInSet(joinDir(subpath), allFileSet, { skipDeclarations: true });
    if (hit) return hit;
  }
  return null;
};

interface TsPathEntry {
  readonly prefix: string;
  readonly suffix: string | null;
  readonly targets: ReadonlyArray<string>;
  readonly baseDir: string;
}

interface TsConfigData {
  readonly baseUrl: string | undefined;
  readonly entries: ReadonlyArray<TsPathEntry>;
}

const loadTsConfigFile = (
  rootDir: string,
  relPath: string,
  cache: Map<string, TsConfigData>,
  visiting: Set<string>,
): TsConfigData => {
  const norm = Path.posix.normalize(relPath);
  const cached = cache.get(norm);
  if (cached) return cached;
  if (visiting.has(norm)) return { baseUrl: undefined, entries: [] };
  visiting.add(norm);

  const abs = Path.join(rootDir, norm);
  const raw = readJsonc(abs);
  const configDir = Path.posix.dirname(norm);

  let inheritedBaseUrl: string | undefined;
  const entryMap = new Map<string, TsPathEntry>();

  const extendsVal = raw.extends;
  const parents = typeof extendsVal === "string" ? [extendsVal] : Array.isArray(extendsVal) ? extendsVal : [];
  for (const parentSpec of parents) {
    if (typeof parentSpec !== "string" || !parentSpec.startsWith(".")) continue;
    const base = configDir === "." ? parentSpec : Path.posix.join(configDir, parentSpec);
    const parentRel = [base, `${base}.json`].find((c) => Fs.existsSync(Path.join(rootDir, c)));
    if (!parentRel) continue;
    const parent = loadTsConfigFile(rootDir, parentRel, cache, visiting);
    if (parent.baseUrl !== undefined) inheritedBaseUrl = parent.baseUrl;
    for (const e of parent.entries) {
      entryMap.set(e.suffix === null ? e.prefix : `${e.prefix}*${e.suffix}`, e);
    }
  }

  const co = (raw.compilerOptions as Record<string, unknown> | undefined) ?? {};
  const baseUrl =
    typeof co.baseUrl === "string"
      ? Path.posix.normalize(configDir === "." ? co.baseUrl : Path.posix.join(configDir, co.baseUrl))
      : inheritedBaseUrl;

  if (co.paths && typeof co.paths === "object" && !Array.isArray(co.paths)) {
    const pathsBaseDir = baseUrl ?? configDir;
    for (const [pattern, rawTargets] of Object.entries(co.paths as Record<string, unknown>)) {
      if (!Array.isArray(rawTargets)) continue;
      const targets = rawTargets.filter((t): t is string => typeof t === "string");
      if (targets.length === 0) continue;
      const star = pattern.indexOf("*");
      entryMap.set(pattern, {
        prefix: star === -1 ? pattern : pattern.slice(0, star),
        suffix: star === -1 ? null : pattern.slice(star + 1),
        targets,
        baseDir: pathsBaseDir,
      });
    }
  }

  const entries = [...entryMap.values()].sort((a, b) => {
    if ((a.suffix === null) !== (b.suffix === null)) return a.suffix === null ? -1 : 1;
    return b.prefix.length - a.prefix.length;
  });
  const data: TsConfigData = { baseUrl, entries };
  cache.set(norm, data);
  return data;
};

const loadTsConfigs = (
  rootDir: string,
  files: ReadonlyArray<string>,
): ReadonlyMap<string, TsConfigData> => {
  const byDir = new Map<string, TsConfigData>();
  const cache = new Map<string, TsConfigData>();
  for (const file of files) {
    if (Path.posix.basename(file) !== "tsconfig.json") continue;
    const data = loadTsConfigFile(rootDir, file, cache, new Set());
    if (data.entries.length > 0 || data.baseUrl !== undefined) {
      byDir.set(Path.posix.dirname(file), data);
    }
  }
  return byDir;
};

const resolveWithTsConfigData = (
  data: TsConfigData,
  spec: string,
  allFileSet: ReadonlySet<string>,
  external: ReadonlySet<string>,
): string | null => {
  for (const entry of data.entries) {
    if (entry.suffix === null) {
      if (spec !== entry.prefix) continue;
      for (const target of entry.targets) {
        const cand = entry.baseDir === "." ? target : Path.posix.join(entry.baseDir, target);
        const hit = resolveInSet(cand, allFileSet);
        if (hit) return hit;
      }
    } else {
      if (
        !spec.startsWith(entry.prefix) ||
        !spec.endsWith(entry.suffix) ||
        spec.length < entry.prefix.length + entry.suffix.length
      ) {
        continue;
      }
      const mid = spec.slice(entry.prefix.length, spec.length - entry.suffix.length);
      for (const target of entry.targets) {
        const substituted = target.replace("*", mid);
        const cand = entry.baseDir === "." ? substituted : Path.posix.join(entry.baseDir, substituted);
        const hit = resolveInSet(cand, allFileSet);
        if (hit) return hit;
      }
    }
  }
  if (data.baseUrl !== undefined && !external.has(packageName(spec))) {
    const cand = data.baseUrl === "." ? spec : Path.posix.join(data.baseUrl, spec);
    const hit = resolveInSet(cand, allFileSet);
    if (hit) return hit;
  }
  return null;
};

const resolveTsConfig = (
  fromRel: string,
  spec: string,
  tsConfigs: ReadonlyMap<string, TsConfigData>,
  allFileSet: ReadonlySet<string>,
  external: ReadonlySet<string>,
): string | null => {
  if (tsConfigs.size === 0) return null;
  let dir = Path.posix.dirname(fromRel);
  const tried = new Set<string>();
  while (true) {
    const data = tsConfigs.get(dir);
    if (data && !tried.has(dir)) {
      tried.add(dir);
      const hit = resolveWithTsConfigData(data, spec, allFileSet, external);
      if (hit) return hit;
    }
    if (dir === ".") break;
    dir = Path.posix.dirname(dir);
  }
  return null;
};

type AliasRule =
  | { readonly kind: "string"; readonly find: string; readonly replacement: string; readonly configDir: string }
  | { readonly kind: "regex"; readonly find: RegExp; readonly replacement: string; readonly configDir: string };

const VITE_CONFIG_FILE = /(?:^|\/)(?:(?:vite|vitest)\.config|vitest\.(?:workspace|projects))\.[cm]?[jt]s$/;

/** Extracts the body inside a balanced `{...}` or `[...]` starting at `openIndex`. */
const extractBalanced = (text: string, openIndex: number): string | null => {
  const open = text[openIndex];
  const close = open === "{" ? "}" : open === "[" ? "]" : null;
  if (!close) return null;
  let depth = 0;
  let prevSig = "";
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl === -1) return null;
      i = nl;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      for (i++; i < text.length; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === ch) break;
      }
      prevSig = ch;
      continue;
    }
    if (ch === "/" && (prevSig === "" || ":,[(=!&|?{;".includes(prevSig))) {
      for (i++; i < text.length; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "/") break;
      }
      prevSig = "/";
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
    if (!/\s/.test(ch)) prevSig = ch;
  }
  return null;
};

const splitTopLevel = (body: string): Array<string> => {
  const parts: Array<string> = [];
  let start = 0;
  let depth = 0;
  let prevSig = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "/" && body[i + 1] === "/") {
      const nl = body.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && body[i + 1] === "*") {
      const end = body.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      for (i++; i < body.length; i++) {
        if (body[i] === "\\") i++;
        else if (body[i] === ch) break;
      }
      prevSig = ch;
      continue;
    }
    if (ch === "/" && (prevSig === "" || ":,[(=!&|?{;".includes(prevSig))) {
      for (i++; i < body.length; i++) {
        if (body[i] === "\\") i++;
        else if (body[i] === "/") break;
      }
      prevSig = "/";
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      const slice = body.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
    if (!/\s/.test(ch)) prevSig = ch;
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
};

const stripLeadingComments = (s: string): string =>
  s.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "").trim();

/** Extracts a relative path from common static Vite alias replacement expressions. */
const extractStaticPath = (expr: string): string | null => {
  const trimmed = stripLeadingComments(expr);
  const strMatch = /^["']([^"']+)["']$/.exec(trimmed);
  if (strMatch) return strMatch[1]!;

  const urlMatch = /new\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/.exec(trimmed);
  if (urlMatch) return urlMatch[1]!;

  const resolveMatch = /^(?:[A-Za-z_$][\w$]*\.)?(?:resolve|join)\s*\(([^()]+)\)$/.exec(trimmed);
  if (resolveMatch) {
    const args = splitTopLevel(resolveMatch[1]!);
    const segments: Array<string> = [];
    for (const arg of args) {
      const s = /^["']([^"']+)["']$/.exec(arg);
      if (s) {
        segments.push(s[1]!);
      } else if (/^(?:__dirname|import\.meta\.dirname|process\.cwd\(\)|root|rootDir)$/.test(arg)) {
        continue;
      } else {
        return null;
      }
    }
    if (segments.length > 0) return Path.posix.join(...segments);
  }
  return null;
};

const parseViteAliases = (content: string, configDir: string): Array<AliasRule> => {
  const rules: Array<AliasRule> = [];
  const aliasRe = /\balias\s*:\s*([\[{])/g;
  for (const m of content.matchAll(aliasRe)) {
    const openIdx = m.index! + m[0].length - 1;
    const body = extractBalanced(content, openIdx);
    if (!body) continue;
    if (m[1] === "{") {
      const objRules: Array<AliasRule> = [];
      for (const entry of splitTopLevel(body)) {
        const kv = /^(?:["']([^"']+)["']|([A-Za-z_$][\w$-]*))\s*:\s*([\s\S]+)$/.exec(stripLeadingComments(entry));
        if (!kv) continue;
        const find = kv[1] ?? kv[2]!;
        const replacement = extractStaticPath(kv[3]!);
        if (replacement !== null) {
          objRules.push({ kind: "string", find, replacement, configDir });
        }
      }
      objRules.sort((a, b) => (b.kind === "string" ? b.find.length : 0) - (a.kind === "string" ? a.find.length : 0));
      rules.push(...objRules);
    } else {
      for (const rawItem of splitTopLevel(body)) {
        const item = stripLeadingComments(rawItem);
        if (!item.startsWith("{")) continue;
        const inner = extractBalanced(item, 0);
        if (!inner) continue;
        let findStr: string | null = null;
        let findRe: RegExp | null = null;
        let replacement: string | null = null;
        for (const prop of splitTopLevel(inner)) {
          const kv = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/.exec(stripLeadingComments(prop));
          if (!kv) continue;
          const [, key, val] = kv;
          if (key === "find") {
            const s = /^["']([^"']+)["']$/.exec(val!.trim());
            const r = /^\/((?:\\.|[^/\\])+)\/([dgimsuvy]*)$/.exec(val!.trim());
            if (s) findStr = s[1]!;
            else if (r) {
              try {
                findRe = new RegExp(r[1]!, r[2]);
              } catch {
                // ignore invalid regex
              }
            }
          } else if (key === "replacement") {
            replacement = extractStaticPath(val!);
          }
        }
        if (replacement === null) continue;
        if (findStr !== null) rules.push({ kind: "string", find: findStr, replacement, configDir });
        else if (findRe !== null) rules.push({ kind: "regex", find: findRe, replacement, configDir });
      }
    }
  }
  return rules;
};

const loadViteAliases = (rootDir: string, files: ReadonlyArray<string>): ReadonlyArray<AliasRule> => {
  const rules: Array<AliasRule> = [];
  for (const file of files) {
    if (!VITE_CONFIG_FILE.test(file)) continue;
    try {
      const content = Fs.readFileSync(Path.join(rootDir, file), "utf-8");
      rules.push(...parseViteAliases(content, Path.posix.dirname(file)));
    } catch {
      // ignore unreadable config
    }
  }
  // Prefer deeper (more specific) config dirs before root "."
  rules.sort((a, b) => {
    const da = a.configDir === "." ? 0 : a.configDir.split("/").length;
    const db = b.configDir === "." ? 0 : b.configDir.split("/").length;
    return db - da;
  });
  return rules;
};

const resolveViteAlias = (
  fromRel: string,
  spec: string,
  rules: ReadonlyArray<AliasRule>,
  allFileSet: ReadonlySet<string>,
): string | null => {
  for (const rule of rules) {
    if (rule.configDir !== "." && !fromRel.startsWith(`${rule.configDir}/`)) continue;
    let replaced: string;
    if (rule.kind === "regex") {
      if (!rule.find.test(spec)) continue;
      replaced = spec.replace(rule.find, rule.replacement);
    } else if (spec === rule.find) {
      replaced = rule.replacement;
    } else if (rule.find.endsWith("/") && spec.startsWith(rule.find)) {
      replaced = `${rule.replacement}${spec.slice(rule.find.length)}`;
    } else if (spec.startsWith(`${rule.find}/`)) {
      replaced = `${rule.replacement.replace(/\/+$/, "")}${spec.slice(rule.find.length)}`;
    } else {
      continue;
    }
    const clean = replaced.replace(/^\/+/, "");
    const cand = rule.configDir === "." ? clean : Path.posix.join(rule.configDir, clean);
    const hit = resolveInSet(cand, allFileSet);
    if (hit) return hit;
  }
  return null;
};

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
  const { external, workspacePackages } = scanPackages(rootDir, allFiles);
  const tsConfigs = loadTsConfigs(rootDir, allFiles);
  const viteAliases = loadViteAliases(rootDir, allFiles);
  for (const rel of allFiles) {
    if (!CODE_FILE.test(rel)) continue;
    const parsed = readCode(Path.join(rootDir, rel));
    if (parsed.untraceable) unclear.add(rel);
    if (parsed.network) network.add(rel);
    if (parsed.marked) marked.add(rel);
    for (const spec of parsed.specs) {
      let target: string | null = null;
      if (!spec.startsWith(".")) {
        const name = packageName(spec);
        const isBuiltin =
          spec.startsWith("node:") || spec === "bun" || spec.startsWith("bun:") || BUILTINS.has(name);
        if (isBuiltin) {
          if (UNTRACEABLE_MODULES.test(spec)) unclear.add(rel);
          continue;
        }
        target =
          resolveViteAlias(rel, spec, viteAliases, allFileSet) ??
          resolveTsConfig(rel, spec, tsConfigs, allFileSet, external) ??
          resolveWorkspacePackage(spec, workspacePackages, allFileSet);
        if (!target) {
          const known = external.has(name);
          if (!known || UNTRACEABLE_MODULES.test(spec)) unclear.add(rel);
          continue;
        }
      } else {
        target = resolveSpec(rel, spec, allFileSet);
      }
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
  const configText = configTexts(rootDir, graph.allFiles);
  for (const file of changedFiles) {
    const reached = dependentsIn(graph, [file]);
    if (![...reached].some((f) => testSet.has(f))) {
      return everything(`No test imports ${file}, so its effect is unclear`);
    }
    // A config file, or a setup file it names, runs before every test, even if a test imports it too.
    const entry = [...reached].find(
      (f) => !testSet.has(f) && (loadedByRunner(f) || CONFIG_FILE.test(f) || namedInConfig(configText, f)),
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
