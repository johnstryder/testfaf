import * as Fs from "node:fs";
import * as Path from "node:path";
import { parseSwiftOutput, swiftCommand, swiftSelection, swiftTestFiles } from "./swift.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { STORYBOOK_REPORTER, storyTestFiles } from "./storybook.ts";
import { cppCommand } from "./cpp.ts";
import { isRstestTestFile, parseRstestCounts, RSTEST_CONFIG, rstestArgs, rstestMatchesExactly, rstestScriptFlags, rstestTestFiles } from "./rstest.ts";
import { parsePhpunitCounts, phpunitCommand, phpunitMatchedNothing } from "./phpunit.ts";
import { parsePestOutput, pestCommand, pestFoundNoTests, pestTestFiles, usesPest } from "./pest.ts";
import { cypressCommand, cypressSpecs, parseCypressCounts } from "./cypress.ts";
import { discoverMaestroFlows, maestroCommand, maestroMatchedNothing, parseMaestroCounts } from "./maestro.ts";
import { denoCommand, denoTestFiles, detectDeno, isDenoTestFile, parseDenoCounts } from "./deno.ts";
import { odinCommand, odinCounts, odinTestPackages } from "./odin.ts";
import { besideTUnit, findTUnit, hasOtherDotnetTests, parseTUnit, tunitCommand } from "./tunit.ts";
import {
  isMinitestFile,
  minitestCommand,
  minitestFiles,
  minitestMatchedNothing,
  minitestSupportsSharding,
  parseMinitest,
} from "./minitest.ts";
import { gleamCommand, gleamCounts, gleamFoundNoTests } from "./gleam.ts";
import { parseRocOutput, rocCommand, rocTestFiles } from "./roc.ts";
import { DART_NO_TESTS, dartCommand, dartRunnerFor, dartTestFiles, parseDartCounts } from "./dart.ts";
import { moonbitCommand, moonbitManifest, moonbitNoneSupported, moonbitPackages, parseMoonbit } from "./moonbit.ts";
import { elixirCommand, elixirSuite, isElixirTestFile, isMixOutput, mixMatchedNoTests, parseExUnit } from "./elixir.ts";
import { declaresMojo, isMojoTestFile, mojoCommand, mojoTestFiles, parseMojoOutput } from "./mojo.ts";
import type { DetectedRunner, DetectedSuite, RunnerKind } from "../schema.ts";
import { bloodCommand, bloodMatchedNothing, bloodTestFiles, isBloodRoot, parseBlood } from "./blood.ts";
import { isLeanTestFile, leanCommand, leanSuite, parseLean } from "./lean.ts";
import { gradleTestPatterns, jvmCommand, mavenTestPatterns, parseJvmCounts } from "./jvm.ts";
import { changedLines, toHunks } from "./mutate.ts";

export interface ShardCommand {
  readonly cmd: ReadonlyArray<string>;
  readonly env: Record<string, string>;
}

export interface ParsedTestCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

/** The tool stopped because the name filter, or the backend in use, left nothing to run in these files. Not a failing test. */
export const matchedNoTests = (runner: RunnerKind, output: string, exitCode: number): boolean =>
  (runner === "bun" && exitCode !== 0 && /^error: regex .* matched 0 tests/m.test(Bun.stripANSI(output))) ||
  (runner === "maestro" && exitCode !== 0 && maestroMatchedNothing(output)) ||
  (runner === "pytest" && exitCode === 5) ||
  (runner === "tunit" && exitCode === 8) ||
  (runner === "phpunit" && phpunitMatchedNothing(Bun.stripANSI(output), exitCode)) ||
  (runner === "pest" && exitCode !== 0 && pestFoundNoTests(Bun.stripANSI(output))) ||
  (runner === "minitest" && exitCode !== 0 && minitestMatchedNothing(Bun.stripANSI(output))) ||
  (runner === "gleam" && gleamFoundNoTests(Bun.stripANSI(output))) ||
  ((runner === "dart-test" || runner === "flutter-test") && exitCode === DART_NO_TESTS) ||
  (runner === "moonbit" && exitCode !== 0 && moonbitNoneSupported(Bun.stripANSI(output))) ||
  (runner === "exunit" && mixMatchedNoTests(output, exitCode)) ||
  (runner === "blood-test" && exitCode === 2 && bloodMatchedNothing(Bun.stripANSI(output)));

const round2 = (ms: number) => Math.round(ms * 100) / 100;
const toMs = (value: string, unit: string) => Number(value) * (unit === "s" ? 1000 : 1);

/**
 * How long each of a shard's files took, in ms, from the runner's own report. Only `bun`
 * (the sum of each file's test times), `vitest` (each file line) and `go-test` (each package
 * line) report it; any other runner, or a report without it, gives `{}`. Only `files` appear.
 */
export const parseFileTimings = (
  runner: RunnerKind,
  stdout: string,
  stderr: string,
  files: ReadonlyArray<string>,
): Record<string, number> => {
  const ours = new Set(files);
  const out: Record<string, number> = {};
  const add = (file: string, ms: number) => {
    if (ours.has(file) && Number.isFinite(ms)) out[file] = round2((out[file] ?? 0) + ms);
  };
  const lines = Bun.stripANSI(`${stdout}\n${stderr}`).split("\n");

  if (runner === "bun") {
    // "a.test.ts:" starts a file (wrapped in "::group::a.test.ts:" under GITHUB_ACTIONS);
    // "(pass) name [30.31ms]" is one of its tests.
    let current: string | null = null;
    for (const line of lines) {
      if (line === "::endgroup::") {
        current = null;
        continue;
      }
      if (line.startsWith("::") && !line.startsWith("::group::")) continue;
      const header = line.match(/^(?:::group::)?(\S.*\.[cm]?[jt]sx?):$/);
      if (header) {
        current = header[1]!;
        continue;
      }
      const t = line.match(/^(?:\((?:pass|fail)\)|[✓✗]) .* \[([\d.]+)(ms|s)\]$/);
      if (t && current !== null) add(current, toMs(t[1]!, t[2]!));
    }
  } else if (runner === "vitest") {
    // " ✓ test/a.test.ts (2 tests) 31ms", " ❯ test/b.test.ts (2 tests | 1 failed) 1.20s"
    for (const line of lines) {
      const m = line.match(/^ [✓❯×↓] (?:\|[^|]+\| )?(\S+) \(\d+ tests?[^)]*\) ([\d.]+)(ms|s)\s*$/);
      if (m) add(m[1]!, toMs(m[2]!, m[3]!));
    }
  } else if (runner === "go-test") {
    // "ok  \texample.com/m/pkg\t0.153s" or "FAIL\texample.com/m/pkg\t0.012s"; "(cached)" took no time.
    const dirs = files.filter((f) => f !== "./").map((f) => [f, f.replace(/^\.\//, "").replace(/\/$/, "")] as const);
    for (const line of lines) {
      const m = line.match(/^(?:ok|FAIL)\s+(\S+)\s+([\d.]+)s\b/);
      if (!m) continue;
      const pkg = m[1]!;
      const match = dirs
        .filter(([, d]) => pkg === d || pkg.endsWith(`/${d}`))
        .sort((a, b) => b[1].length - a[1].length)[0];
      const file = match?.[0] ?? (ours.has("./") && out["./"] === undefined ? "./" : null);
      if (file !== null) add(file, toMs(m[2]!, "s"));
    }
  }
  return out;
};

export interface RunnerDetectorService {
  readonly detect: (
    rootDir: string,
    override?: RunnerKind,
  ) => Effect.Effect<DetectedRunner>;
  readonly buildShardCommand: (opts: {
    readonly rootDir: string;
    readonly runner: RunnerKind;
    readonly files: ReadonlyArray<string>;
    readonly filter?: string;
    readonly shardIndex: number;
    readonly shardCount: number;
    /** False when `files` is only a part the caller picked. Default: true. */
    readonly allFiles?: boolean;
    /** How many tests may run at once inside one shard. Default: 1. */
    readonly jobs?: number;
  }) => ShardCommand;
  readonly parseOutput: (
    runner: RunnerKind,
    stdout: string,
    stderr: string,
    exitCode: number,
  ) => ParsedTestCounts;
}

export class RunnerDetector extends Context.Service<
  RunnerDetector,
  RunnerDetectorService
>()("RunnerDetector") {}

const IGNORED_DIRS = new Set([
  ".git",
  ".github",
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  "coverage",
  ".venv",
  "venv",
  ".pixi",
  "__pycache__",
  "target",
  ".gradle",
  ".build",
  ".lake",
  ".blood",
  "bin",
  "obj",
  "vendor",
  ".testfaf",
  "examples",
  "evals",
  "fixtures",
  "__fixtures__",
]);

export const walkFiles = (rootDir: string): Array<string> => {
  const results: Array<string> = [];
  const visit = (absDir: string, relDir: string) => {
    let entries: Array<Fs.Dirent>;
    try {
      entries = Fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = Path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        visit(abs, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  visit(rootDir, "");
  results.sort();
  return results;
};

interface PackageJsonShape {
  readonly scripts?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

const readPackageJson = (rootDir: string): PackageJsonShape | null => {
  const p = Path.join(rootDir, "package.json");
  if (!Fs.existsSync(p)) return null;
  try {
    return JSON.parse(Fs.readFileSync(p, "utf-8")) as PackageJsonShape;
  } catch {
    return null;
  }
};

const hasDep = (pkg: PackageJsonShape | null, name: string): boolean =>
  Boolean(pkg?.dependencies?.[name] ?? pkg?.devDependencies?.[name]);

const isJsTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:__tests__\/.*\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)|.*\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs))$/.test(
    rel,
  );

/** A file only Storybook's config makes a test. Its `stories` globs may use any name. */
const isStoryFile = (rel: string): boolean => /\.stor(?:y|ies)\.\w+$/.test(rel) || !isJsTestFile(rel);

const isPlaywrightTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:e2e|playwright|tests-e2e|__checks__)\/.*\.(?:spec|test)\.(?:ts|js)$/.test(
    rel,
  ) || /\.e2e\.(?:spec|test)\.(?:ts|js)$/.test(rel);

/**
 * Folders of this project that its virtual environment loads by absolute path ("editable"
 * installs), relative to `rootDir`. Those paths name the folder the project was uploaded
 * from, so without this, tests would import that copy and not the revision's.
 */
const editablePaths = (rootDir: string): Array<string> => {
  const found = new Set<string>();
  for (const name of [".venv", "venv"]) {
    const venv = Path.join(rootDir, name);
    if (!Fs.existsSync(venv)) continue;
    const real = Fs.realpathSync(venv);
    const original = Path.dirname(real);
    const add = (path: string) => {
      const rel = Path.relative(original, path);
      if (!rel.startsWith("..") && Fs.existsSync(Path.join(rootDir, rel))) found.add(rel || ".");
    };
    for (const pth of new Bun.Glob("lib/python*/site-packages/*.pth").scanSync({ cwd: real, dot: true })) {
      for (const line of Fs.readFileSync(Path.join(real, pth), "utf-8").split(/\r?\n/)) {
        if (Path.isAbsolute(line)) add(line.trim());
        // setuptools 64+ loads editables through a finder whose MAPPING names each package's folder.
        const finder = /^import (__editable___\w+_finder)\b/.exec(line)?.[1];
        const file = finder && Path.join(real, Path.dirname(pth), `${finder}.py`);
        if (!file || !Fs.existsSync(file)) continue;
        const mapping = /^MAPPING\b[^=]*=\s*\{([^}]*)\}/m.exec(Fs.readFileSync(file, "utf-8"))?.[1] ?? "";
        for (const [, , name, , folder] of mapping.matchAll(/(['"])(.*?)\1\s*:\s*(['"])(.*?)\3/g)) {
          // Only a folder named after its package can be found from its parent on PYTHONPATH.
          if (name && folder && Path.basename(folder) === name.split(".").pop()) add(Path.dirname(folder));
        }
      }
    }
  }
  return [...found];
};

/** pytest's default `python_files`: matched against the file name only, never a folder. */
const isPythonTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:test_[^/]*\.py|[^/]*_test\.py)$/.test(rel);

const readText = (path: string): string | null => {
  try {
    return Fs.readFileSync(path, "utf-8");
  } catch {
    return null;
  }
};

/** `key`'s value in `[section]` of an ini file, joined with its indented continuation lines. */
const iniValue = (text: string, section: string, key: string): string | null => {
  let inSection = false;
  let value: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      if (value !== null) break;
      inSection = header[1]!.trim() === section;
      continue;
    }
    if (!inSection) continue;
    if (value !== null) {
      if (/^\s+\S/.test(line)) {
        value += ` ${line.trim()}`;
        continue;
      }
      break;
    }
    const m = new RegExp(`^${key}\\s*[=:]\\s*(.*)$`).exec(line);
    if (m) value = m[1]!.trim();
  }
  return value;
};

const iniHasSection = (text: string, section: string): boolean =>
  text.split(/\r?\n/).some((line) => line.trim() === `[${section}]`);

/**
 * The `testpaths` a project gives pytest, from the config file pytest itself would pick
 * (pytest.ini, pyproject.toml, tox.ini, then setup.cfg); `null` when none is set. A bare
 * `pytest` collects only under them, so test files elsewhere (benchmarks, a second suite with
 * its own conftest) are not part of the project's suite.
 */
const pytestTestPaths = (rootDir: string): Array<string> | null => {
  const split = (raw: string | null) => (raw ? raw.split(/\s+/).filter(Boolean) : null);
  for (const name of ["pytest.ini", ".pytest.ini"]) {
    const text = readText(Path.join(rootDir, name));
    // pytest uses a pytest.ini even when it has no [pytest] section.
    if (text !== null) return split(iniValue(text, "pytest", "testpaths"));
  }
  const pyproject = readText(Path.join(rootDir, "pyproject.toml"));
  if (pyproject !== null) {
    let tool: { pytest?: { testpaths?: unknown; ini_options?: { testpaths?: unknown } } } | undefined;
    try {
      tool = (Bun.TOML.parse(pyproject) as { tool?: typeof tool }).tool;
    } catch {
      tool = undefined;
    }
    if (tool?.pytest) {
      const raw = tool.pytest.ini_options?.testpaths ?? tool.pytest.testpaths;
      if (Array.isArray(raw)) return raw.map(String);
      return typeof raw === "string" ? split(raw) : null;
    }
  }
  for (const [name, section] of [["tox.ini", "pytest"], ["setup.cfg", "tool:pytest"]] as const) {
    const text = readText(Path.join(rootDir, name));
    if (text !== null && iniHasSection(text, section)) return split(iniValue(text, section, "testpaths"));
  }
  return null;
};

/** Whether `rel` lies under one of pytest's `testpaths`, which may be globs. */
const underTestPaths = (rel: string, testPaths: ReadonlyArray<string>): boolean =>
  testPaths.some((raw) => {
    const p = raw.replace(/^\.\//, "").replace(/\/+$/, "");
    if (p === "" || p === ".") return true;
    if (rel === p || rel.startsWith(`${p}/`)) return true;
    if (!/[*?[]/.test(p)) return false;
    const glob = new Bun.Glob(p);
    const parts = rel.split("/");
    return parts.some((_, i) => glob.match(parts.slice(0, i + 1).join("/")));
  });

const isGoTestFile = (rel: string): boolean => /_test\.go$/.test(rel);

const isRustTestFile = (rel: string): boolean =>
  /(?:^|\/)tests\/.*\.rs$/.test(rel) || rel.endsWith(".rs");

const isJvmTestFile = (rel: string): boolean =>
  /(?:^|\/)src\/test\/.*\.(?:java|kt|scala|groovy)$/.test(rel) ||
  /(?:^|\/)(?:.*Tests?|Test.*|.*Spec)\.(?:java|kt)$/.test(rel);

const isCppTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:test_.*|.*_test|.*_tests|.*Test|.*Tests)\.(?:c|cc|cpp|cxx)$/.test(
    rel,
  ) || /(?:^|\/)tests?\/.*\.(?:c|cc|cpp|cxx)$/.test(rel);

const isZigTestFile = (rel: string): boolean => rel.endsWith(".zig");

/** 1-based inclusive line range of a hunk or test block. */
export interface LineHunk {
  readonly startLine: number;
  readonly endLine: number;
}

export interface InlineTestChange {
  readonly hasTestChanges: boolean;
  readonly hasSourceChanges: boolean;
}

/** Files whose language puts unit tests inline in ordinary source files (Rust and Zig). */
export const isInlineTestFile = (rel: string): boolean => rel.endsWith(".rs") || rel.endsWith(".zig");

const isUnderTestsDir = (rel: string): boolean => /(?:^|\/)tests\//.test(rel);

const isIdentStart = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z_]/.test(ch);
const isIdentChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

const rustTestRanges = (src: string): Array<LineHunk> => {
  const n = src.length;
  const totalLines = src.split("\n").length;
  let i = 0;
  let line = 1;
  const ranges: Array<LineHunk> = [];

  const advance = () => {
    if (src[i] === "\n") line++;
    i++;
  };

  const skipWsAndComments = () => {
    while (i < n) {
      const ch = src[i]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        advance();
      } else if (ch === "/" && src[i + 1] === "/") {
        while (i < n && src[i] !== "\n") advance();
      } else if (ch === "/" && src[i + 1] === "*") {
        advance();
        advance();
        let depth = 1;
        while (i < n && depth > 0) {
          if (src[i] === "/" && src[i + 1] === "*") {
            advance();
            advance();
            depth++;
          } else if (src[i] === "*" && src[i + 1] === "/") {
            advance();
            advance();
            depth--;
          } else {
            advance();
          }
        }
      } else {
        break;
      }
    }
  };

  /** Skips Rust strings, raw strings (`r#"..."#`), byte/c strings, and char literals (not lifetimes). */
  const skipStringOrChar = (): boolean => {
    const ch = src[i]!;
    // Raw string: r"...", r#"..."#, br#"..."#, cr#"..."#
    const rawOffset = (ch === "b" || ch === "c") && src[i + 1] === "r" ? 1 : ch === "r" ? 0 : -1;
    if (rawOffset >= 0) {
      let j = i + rawOffset + 1;
      let hashes = 0;
      while (j < n && src[j] === "#") {
        hashes++;
        j++;
      }
      if (src[j] === '"') {
        while (i <= j) advance();
        while (i < n) {
          if (src[i] === '"') {
            advance();
            let k = 0;
            while (k < hashes && src[i] === "#") {
              advance();
              k++;
            }
            if (k === hashes) return true;
          } else {
            advance();
          }
        }
        return true;
      }
    }
    // Normal / byte / c string: "...", b"...", c"..."
    if (ch === '"' || ((ch === "b" || ch === "c") && src[i + 1] === '"')) {
      if (ch !== '"') advance();
      advance();
      while (i < n) {
        if (src[i] === "\\") {
          advance();
          if (i < n) advance();
        } else if (src[i] === '"') {
          advance();
          return true;
        } else {
          advance();
        }
      }
      return true;
    }
    // Char / byte literal: 'a', '\'', b'}' (distinguished from lifetimes like 'a / 'static)
    if (ch === "'" || (ch === "b" && src[i + 1] === "'")) {
      const start = ch === "b" ? i + 1 : i;
      if (src[start + 1] === "\\") {
        while (i <= start) advance();
        advance();
        if (i < n) advance();
        while (i < n && src[i] !== "'" && src[i] !== "\n") advance();
        if (src[i] === "'") advance();
        return true;
      }
      if (src[start + 1] !== undefined && src[start + 1] !== "\n" && src[start + 2] === "'") {
        while (i <= start + 2) advance();
        return true;
      }
    }
    return false;
  };

  const skipBalanced = (open: string, close: string) => {
    if (src[i] !== open) return;
    advance();
    let depth = 1;
    while (i < n && depth > 0) {
      skipWsAndComments();
      if (i >= n) break;
      if (skipStringOrChar()) continue;
      if (src[i] === open) {
        depth++;
        advance();
      } else if (src[i] === close) {
        depth--;
        advance();
      } else {
        advance();
      }
    }
  };

  let attrStartLine: number | null = null;
  let attrIsCfgTest = false;
  let attrIsTest = false;

  while (i < n) {
    skipWsAndComments();
    if (i >= n) break;

    if (src[i] === "#" && (src[i + 1] === "[" || (src[i + 1] === "!" && src[i + 2] === "["))) {
      const isInner = src[i + 1] === "!";
      if (!isInner && attrStartLine === null) attrStartLine = line;
      advance();
      if (isInner) advance();
      const contentStart = i + 1;
      skipBalanced("[", "]");
      const attrBody = src.slice(contentStart, Math.max(contentStart, i - 1));
      const isCfgTest = /^\s*cfg\s*\(\s*(?:test|all\s*\(\s*test\b)/.test(attrBody);
      const isTest = /^\s*(?:::)?(?:[A-Za-z_]\w*::)*test(?:\s*\([\s\S]*\))?\s*$/.test(attrBody);
      if (isInner) {
        if (isCfgTest) return [{ startLine: 1, endLine: totalLines }];
      } else {
        if (isCfgTest) attrIsCfgTest = true;
        if (isTest) attrIsTest = true;
      }
      continue;
    }

    if (attrStartLine !== null && (attrIsCfgTest || attrIsTest)) {
      let sawFn = false;
      while (i < n) {
        skipWsAndComments();
        if (i >= n) break;
        if (src[i] === "{") {
          if (attrIsCfgTest || sawFn) {
            skipBalanced("{", "}");
            ranges.push({ startLine: attrStartLine, endLine: line });
          } else {
            advance();
          }
          break;
        }
        if (src[i] === ";") {
          if (attrIsCfgTest) ranges.push({ startLine: attrStartLine, endLine: line });
          advance();
          break;
        }
        if (src[i] === "(") {
          skipBalanced("(", ")");
        } else if (src[i] === "[") {
          skipBalanced("[", "]");
        } else if (isIdentStart(src[i])) {
          const start = i;
          while (i < n && isIdentChar(src[i])) advance();
          if (src.slice(start, i) === "fn") sawFn = true;
        } else if (!skipStringOrChar()) {
          advance();
        }
      }
      attrStartLine = null;
      attrIsCfgTest = false;
      attrIsTest = false;
      continue;
    }

    attrStartLine = null;
    attrIsCfgTest = false;
    attrIsTest = false;
    if (!skipStringOrChar()) advance();
  }

  return ranges;
};

const zigTestRanges = (src: string): Array<LineHunk> => {
  const n = src.length;
  let i = 0;
  let line = 1;
  const ranges: Array<LineHunk> = [];

  const advance = () => {
    if (src[i] === "\n") line++;
    i++;
  };

  const skipWsAndComments = () => {
    while (i < n) {
      const ch = src[i]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        advance();
      } else if (ch === "/" && src[i + 1] === "/") {
        while (i < n && src[i] !== "\n") advance();
      } else {
        break;
      }
    }
  };

  const skipStringOrChar = (): boolean => {
    const ch = src[i]!;
    // Multiline string literal: \\... to end of line
    if (ch === "\\" && src[i + 1] === "\\") {
      while (i < n && src[i] !== "\n") advance();
      return true;
    }
    // Normal string or @"quoted ident"
    if (ch === '"' || (ch === "@" && src[i + 1] === '"')) {
      if (ch === "@") advance();
      advance();
      while (i < n) {
        if (src[i] === "\\") {
          advance();
          if (i < n) advance();
        } else if (src[i] === '"') {
          advance();
          return true;
        } else {
          advance();
        }
      }
      return true;
    }
    if (ch === "'") {
      advance();
      while (i < n) {
        if (src[i] === "\\") {
          advance();
          if (i < n) advance();
        } else if (src[i] === "'") {
          advance();
          return true;
        } else {
          advance();
        }
      }
      return true;
    }
    return false;
  };

  const skipBalancedBraces = () => {
    if (src[i] !== "{") return;
    advance();
    let depth = 1;
    while (i < n && depth > 0) {
      skipWsAndComments();
      if (i >= n) break;
      if (skipStringOrChar()) continue;
      if (src[i] === "{") {
        depth++;
        advance();
      } else if (src[i] === "}") {
        depth--;
        advance();
      } else {
        advance();
      }
    }
  };

  let prevNonWs = "";
  while (i < n) {
    skipWsAndComments();
    if (i >= n) break;
    if (skipStringOrChar()) {
      prevNonWs = '"';
      continue;
    }
    if (isIdentStart(src[i])) {
      const start = i;
      const startLine = line;
      while (i < n && isIdentChar(src[i])) advance();
      const word = src.slice(start, i);
      if (word === "test" && prevNonWs !== ".") {
        const savedI = i;
        const savedLine = line;
        skipWsAndComments();
        if (src[i] === '"' || (src[i] === "@" && src[i + 1] === '"')) {
          skipStringOrChar();
        } else if (isIdentStart(src[i])) {
          while (i < n && isIdentChar(src[i])) advance();
        }
        skipWsAndComments();
        if (src[i] === "{") {
          skipBalancedBraces();
          ranges.push({ startLine, endLine: line });
          prevNonWs = "}";
          continue;
        }
        i = savedI;
        line = savedLine;
      }
      prevNonWs = "a";
      continue;
    }
    prevNonWs = src[i]!;
    advance();
  }

  return ranges;
};

/** 1-based inclusive line ranges of inline test blocks in a Rust or Zig source file. */
export const inlineTestRanges = (rel: string, content: string): Array<LineHunk> => {
  if (rel.endsWith(".rs")) return rustTestRanges(content);
  if (rel.endsWith(".zig")) return zigTestRanges(content);
  return [];
};

const inRanges = (line: number, ranges: ReadonlyArray<LineHunk>): boolean =>
  ranges.some((r) => line >= r.startLine && line <= r.endLine);

/**
 * Whether a changed hunk (1-based inclusive line range) in a Rust or Zig file falls inside
 * test code: `#[cfg(test)] mod` / `#[test]` blocks (Rust), `test "…"` blocks (Zig), or any
 * file under `tests/`.
 */
export const isTestHunk = (rel: string, content: string, hunk: LineHunk): boolean => {
  if (!isInlineTestFile(rel)) return false;
  if (isUnderTestsDir(rel)) return true;
  const ranges = inlineTestRanges(rel, content);
  if (ranges.length === 0) return false;
  const lines = content.split("\n");
  const start = Math.max(1, hunk.startLine);
  const end = Math.min(lines.length, hunk.endLine);
  if (start > end) return false;
  const nonBlank: Array<number> = [];
  for (let l = start; l <= end; l++) {
    if (lines[l - 1]!.trim() !== "") nonBlank.push(l);
  }
  const check = nonBlank.length > 0 ? nonBlank : Array.from({ length: end - start + 1 }, (_, k) => start + k);
  return check.every((l) => inRanges(l, ranges));
};

/** Whether a Rust or Zig file is under `tests/` or contains at least one inline test block. */
export const hasInlineTests = (rel: string, content: string): boolean =>
  isInlineTestFile(rel) && (isUnderTestsDir(rel) || inlineTestRanges(rel, content).length > 0);

/**
 * Classifies a change to a Rust or Zig file per hunk, checking both removed lines in `before`
 * and added lines in `after`. A file under `tests/` is always test-only; otherwise each hunk
 * is classified against inline test blocks so production edits do not look like test edits.
 */
export const classifyInlineTestChange = (
  rel: string,
  before: string | null,
  after: string | null,
): InlineTestChange => {
  if (before === after) return { hasTestChanges: false, hasSourceChanges: false };
  if (isUnderTestsDir(rel)) return { hasTestChanges: true, hasSourceChanges: false };
  let hasTestChanges = false;
  let hasSourceChanges = false;

  const inspect = (content: string | null, changed: ReadonlyArray<number>) => {
    if (content === null || changed.length === 0) return;
    const ranges = inlineTestRanges(rel, content);
    const lines = content.split("\n");
    for (const [startLine, endLine] of toHunks(changed)) {
      const nonBlank: Array<number> = [];
      for (let l = startLine; l <= endLine; l++) {
        if ((lines[l - 1] ?? "").trim() !== "") nonBlank.push(l);
      }
      const check = nonBlank.length > 0 ? nonBlank : Array.from({ length: endLine - startLine + 1 }, (_, k) => startLine + k);
      for (const l of check) {
        if (inRanges(l, ranges)) hasTestChanges = true;
        else hasSourceChanges = true;
      }
    }
  };

  inspect(after, after === null ? [] : changedLines(before, after));
  inspect(before, before === null ? [] : changedLines(after, before));
  return { hasTestChanges, hasSourceChanges };
};

const isDotnetTestFile = (rel: string): boolean =>
  /(?:Tests?|Spec)\.cs$/.test(rel);

const isRspecTestFile = (rel: string): boolean => /_spec\.rb$/.test(rel);

const isPhpUnitTestFile = (rel: string): boolean => /Test\.php$/.test(rel);

/** gleeunit runs the `_test` functions of every Gleam and Erlang module under `test/`. */
const isGleamTestFile = (rel: string): boolean => /^test\/.*\.(?:gleam|erl)$/.test(rel);

const discoverTestsForRunner = (
  allFiles: ReadonlyArray<string>,
  kind: RunnerKind,
): Array<string> => {
  switch (kind) {
    case "playwright": {
      const e2e = allFiles.filter(isPlaywrightTestFile);
      return e2e.length > 0 ? e2e : allFiles.filter(isJsTestFile);
    }
    case "cypress":
      // Only reached without a cypress.config.*; with one, `cypressSpecs` finds the files.
      return allFiles.filter((f) => /\.cy\.[jt]sx?$/.test(f));
    case "bun":
    case "vitest":
    case "jest":
    case "node-test":
      return allFiles.filter(
        (f) => isJsTestFile(f) && !isPlaywrightTestFile(f),
      );
    case "rstest":
      return allFiles.filter((f) => isRstestTestFile(f) && !isPlaywrightTestFile(f));
    case "maestro":
      return []; // Which flows count depends on what is in them: see `discoverMaestroFlows`.
    case "pytest":
      return allFiles.filter(isPythonTestFile);
    case "go-test": {
      const pkgDirs = new Set<string>();
      for (const f of allFiles) {
        if (isGoTestFile(f)) {
          const dir = Path.posix.dirname(f);
          pkgDirs.add(dir === "." ? "./" : `./${dir}`);
        }
      }
      return Array.from(pkgDirs).sort();
    }
    case "cargo-nextest":
    case "cargo-test":
      return allFiles.filter(isRustTestFile);
    case "gradle":
    case "maven":
      return allFiles.filter(isJvmTestFile);
    case "ctest":
    case "gtest":
      return allFiles.filter(isCppTestFile);
    case "swift-test":
      return allFiles.filter((f) => /(?:^|\/)Tests\/.*\.swift$/.test(f));
    case "zig-test":
      return allFiles.filter(isZigTestFile);
    case "dotnet-test":
    case "tunit": // Only when chosen by hand: `findTUnit` reads the files instead.
      return allFiles.filter(isDotnetTestFile);
    case "rspec":
      return allFiles.filter(isRspecTestFile);
    case "minitest":
      return minitestFiles(allFiles);
    case "mojo":
      return allFiles.filter(isMojoTestFile);
    case "phpunit":
    case "pest":
      return allFiles.filter(isPhpUnitTestFile);
    case "deno":
      return allFiles.filter(isDenoTestFile);
    case "odin-test":
      // Only the sources tell: the detector reads them (`odinTestPackages`), and found none.
    case "moonbit":
      // Packages, found by `moonbitPackages`: `allFiles` leaves out folders that moon does test.
      return [];
    case "gleam":
      return allFiles.filter(isGleamTestFile);
    case "roc-test":
      // Only a file's text shows whether it has tests: see rocTestFiles.
      return [];
    case "dart-test":
    case "flutter-test":
      return allFiles.filter((f) => /^test\/.*_test\.dart$/.test(f));
    case "exunit":
      return allFiles.filter((f) => isElixirTestFile(f) && !isMixOutput(f));
    case "lean":
      return allFiles.filter(isLeanTestFile);
    case "blood-test": // Only when chosen by hand: `bloodTestFiles` reads the files instead.
      return allFiles.filter((f) => f.endsWith(".blood"));
  }
};

const localBin = (rootDir: string, bin: string): string => {
  const candidate = Path.join(rootDir, "node_modules", ".bin", bin);
  return Fs.existsSync(candidate) ? candidate : bin;
};

/**
 * Makes vitest run only the files named, not every path that contains one. Passed inline rather
 * than by path, so it also loads where testfaf's own files are not, as in a remote sandbox.
 */
const VITEST_EXACT_FILES = `data:text/javascript,${encodeURIComponent(
  Fs.readFileSync(Path.join(import.meta.dir, "vitest-exact-files.mjs"), "utf-8"),
)}`;

const supportsShardingFor = (kind: RunnerKind, allFiles: ReadonlyArray<string>): boolean =>
  kind !== "cargo-test" &&
  kind !== "zig-test" &&
  // Two files can import the same module, and each would run its tests.
  kind !== "roc-test" &&
  // A file also brings in the tests elsewhere that call its code.
  kind !== "blood-test" &&
  // One build, and ctest runs the tests side by side itself.
  kind !== "ctest" &&
  kind !== "gtest" &&
  // The same: one build, and TUnit runs its tests side by side.
  kind !== "tunit" &&
  (kind !== "minitest" || minitestSupportsSharding(allFiles)) &&
  // The project's own test program runs everything.
  kind !== "gleam" &&
  // Parallel `flutter test` processes overwrite each other's `build/unit_test_assets`.
  kind !== "flutter-test";

const previewCommand = (kind: RunnerKind): string => {
  switch (kind) {
    case "bun":
      return "bun test <shard-files>";
    case "vitest":
      return "vitest run <shard-files>";
    case "playwright":
      return "playwright test <shard-files>";
    case "cypress":
      return "cypress run --spec <shard-files>";
    case "jest":
      return "jest --runInBand <shard-files>";
    case "node-test":
      return "node --test <shard-files>";
    case "rstest":
      return "rstest run <shard-files>";
    case "maestro":
      return "maestro test --headless <shard-files>";
    case "pytest":
      return "pytest -q <shard-files>";
    case "cargo-nextest":
      return "cargo nextest run --partition count:<i>/<n>";
    case "cargo-test":
      return "cargo test";
    case "go-test":
      return "go test <shard-pkgs>";
    case "gradle":
      return "./gradlew test --tests <shard-classes>";
    case "maven":
      return "./mvnw test -Dtest=<shard-classes>";
    case "ctest":
      return "cmake --build && ctest --output-on-failure";
    case "gtest":
      return "cmake --build && <gtest-bin>";
    case "swift-test":
      return "swift test --filter <shard-tests>";
    case "zig-test":
      return "zig build test";
    case "dotnet-test":
      return "dotnet test --filter <shard-classes>";
    case "tunit":
      return "dotnet build && dotnet exec <test-dll>";
    case "rspec":
      return "bundle exec rspec <shard-files>";
    case "minitest":
      return "bin/rails test <files> | ruby -Ilib -Itest <shard-files>";
    case "mojo":
      return "mojo run <each-shard-file>";
    case "phpunit":
      return "phpunit <shard-files>";
    case "pest":
      return "pest <shard-files>";
    case "deno":
      return "deno test <shard-files>";
    case "odin-test":
      return "odin test <shard-pkg>";
    case "gleam":
      return "gleam test";
    case "roc-test":
      return "roc test --verbose <each-file>";
    case "dart-test":
      return "dart test <shard-files>";
    case "flutter-test":
      return "flutter test <files>";
    case "moonbit":
      return "moon test <shard-pkgs>";
    case "exunit":
      return "mix test <shard-files>";
    case "lean":
      return "lake lean <each-shard-file>";
    case "blood-test":
      return "blood test";
  }
};

const makeSuite = (
  kind: RunnerKind,
  confidence: number,
  reason: string,
  allFiles: ReadonlyArray<string>,
  explicitTests?: Array<string>,
): DetectedSuite => ({
  kind,
  confidence,
  reason,
  commandPreview: previewCommand(kind),
  supportsSharding: supportsShardingFor(kind, allFiles),
  testFiles: explicitTests ?? discoverTestsForRunner(allFiles, kind),
});

/**
 * Polyglot suite detector: scans the workspace once and returns ALL detected
 * test suites ordered from highest confidence / primary suite to secondary suites.
 */
const detectAllSuitesSync = (rootDir: string, override?: RunnerKind): Array<DetectedSuite> => {
  const found = walkFiles(rootDir);
  // Hex packages bring their own C, Rust or Erlang sources, which are not suites of this project.
  const isMixProject = found.includes("mix.exs");
  const everyFile = isMixProject ? found.filter((f) => !isMixOutput(f)) : found;
  const cypress = cypressSpecs(rootDir, everyFile);
  // Cypress specs can be named like another runner's tests (`cypress/e2e/a.spec.ts`).
  const cypressFiles = new Set(cypress?.files);
  const allFiles = everyFile.filter((f) => !cypressFiles.has(f));
  const fileSet = new Set(allFiles);
  const pkg = readPackageJson(rootDir);
  const testScript = pkg?.scripts?.test ?? "";

  const suites: Array<DetectedSuite> = [];
  const seen = new Set<RunnerKind>();
  const push = (suite: DetectedSuite) => {
    if (seen.has(suite.kind)) return;
    seen.add(suite.kind);
    suites.push(suite);
  };

  const pushRstest = (confidence: number, reason: string) => {
    const { files, exact, chosen } = rstestTestFiles(rootDir, allFiles);
    // Files that look like Playwright's are, unless the project includes them and has no Playwright.
    const own = chosen && !hasRootPlaywrightConfig && !hasDep(pkg, "@playwright/test");
    const { missed } = rstestScriptFlags(rootDir);
    const why =
      (exact ? reason : `${reason}; its settings do not show which files are tests, so rstest picks them, in one shard`) +
      (missed === null ? "" : `. Runs will not be green: ${missed}`);
    push({
      ...makeSuite("rstest", confidence, why, allFiles, own ? files : files.filter((f) => !isPlaywrightTestFile(f))),
      supportsSharding: exact && rstestMatchesExactly(rootDir),
    });
  };

  const hasRootVitestConfig = allFiles.some((f) =>
    /^vitest\.config\.(ts|js|mts|mjs|cts|cjs)$/.test(f),
  );
  const hasRootJestConfig = allFiles.some((f) =>
    /^jest\.config\.(ts|js|mjs|cjs|json)$/.test(f),
  );
  const hasRootPlaywrightConfig = allFiles.some((f) =>
    /^playwright\.config\.(ts|js|mjs|cjs)$/.test(f),
  );

  // 1. Explicit JS/TS root `scripts.test`
  if (testScript.includes("vitest")) {
    push(makeSuite("vitest", 0.99, "Root package.json scripts.test runs vitest", allFiles));
  } else if (testScript.includes("jest")) {
    push(makeSuite("jest", 0.99, "Root package.json scripts.test runs jest", allFiles));
  } else if (testScript.includes("bun test")) {
    push(makeSuite("bun", 0.99, "Root package.json scripts.test runs bun test", allFiles));
  } else if (testScript.includes("node --test")) {
    push(makeSuite("node-test", 0.95, "Root package.json scripts.test runs node --test", allFiles));
  } else if (/\brstest\b/.test(testScript)) {
    pushRstest(0.99, "Root package.json scripts.test runs rstest");
  }

  // 2. Vitest (config or dep)
  if (!seen.has("vitest") && (hasRootVitestConfig || hasDep(pkg, "vitest"))) {
    push(
      makeSuite(
        "vitest",
        hasRootVitestConfig ? 0.97 : 0.91,
        hasRootVitestConfig ? "Found root vitest.config.*" : "Found vitest in package.json",
        allFiles,
      ),
    );
  }

  // 3. Jest (config or dep)
  if (!seen.has("jest") && (hasRootJestConfig || hasDep(pkg, "jest"))) {
    push(
      makeSuite(
        "jest",
        hasRootJestConfig ? 0.96 : 0.9,
        hasRootJestConfig ? "Found root jest.config.*" : "Found jest in package.json",
        allFiles,
      ),
    );
  }

  // Rstest (config or dep). Its tests import `@rstest/core`, which only runs under rstest, so
  // they are not bun's even when a bun.lock is here.
  if (allFiles.some((f) => RSTEST_CONFIG.test(f))) {
    pushRstest(0.97, "Found root rstest.config.*");
  } else if (hasDep(pkg, "@rstest/core")) {
    pushRstest(0.96, "Found @rstest/core in package.json");
  }

  // 4. Bun (bun.lock / bunfig.toml / bun:test import)
  if (!seen.has("bun")) {
    const hasRootBun =
      fileSet.has("bun.lock") ||
      fileSet.has("bun.lockb") ||
      fileSet.has("bunfig.toml");
    const hasBunImport =
      !hasRootBun &&
      allFiles.some((f) => {
        if (!isJsTestFile(f)) return false;
        try {
          return Fs.readFileSync(Path.join(rootDir, f), "utf-8").includes("bun:test");
        } catch {
          return false;
        }
      });
    if (hasRootBun || hasBunImport) {
      push(
        makeSuite(
          "bun",
          hasRootBun ? 0.96 : 0.84,
          hasRootBun ? "Found bun.lock / bunfig.toml" : "Found bun:test imports",
          allFiles,
        ),
      );
    }
  }

  // Deno. Files written for it are taken off the other JS runners' suites, which cannot run them.
  const deno = detectDeno(
    rootDir,
    allFiles,
    suites.length > 0 || (testScript !== "" && !/\bdeno test\b/.test(testScript))
      ? allFiles.filter((f) => isJsTestFile(f) && !isPlaywrightTestFile(f))
      : null,
  );
  if (deno) {
    const own = new Set(deno.testFiles);
    for (const [i, s] of suites.entries()) suites[i] = { ...s, testFiles: s.testFiles.filter((f) => !own.has(f)) };
    push(makeSuite("deno", deno.confidence, deno.reason, allFiles, deno.testFiles));
  }

  // 5. Playwright E2E (even alongside unit runner in polyglot monorepos!)
  const pwFiles = allFiles.filter(isPlaywrightTestFile);
  if (
    hasRootPlaywrightConfig ||
    hasDep(pkg, "@playwright/test") ||
    pwFiles.length > 0
  ) {
    const hasUnitRunner =
      seen.has("vitest") || seen.has("jest") || seen.has("rstest") || seen.has("node-test") || testScript.includes("bun test");
    push(
      makeSuite(
        "playwright",
        hasRootPlaywrightConfig ? (hasUnitRunner ? 0.94 : 0.98) : 0.88,
        hasRootPlaywrightConfig
          ? "Found root playwright.config.*"
          : "Found Playwright E2E specs / @playwright/test",
        allFiles,
        pwFiles.length > 0 ? pwFiles : undefined,
      ),
    );
  }

  // Cypress E2E and component tests
  if (cypress) {
    const hasUnitRunner =
      seen.has("vitest") || seen.has("jest") || seen.has("rstest") || seen.has("node-test") || testScript.includes("bun test");
    push(
      makeSuite(
        "cypress",
        hasUnitRunner ? 0.94 : 0.98,
        cypress.exact
          ? "Found root cypress.config.*"
          : "Found root cypress.config.*; its specPattern could not be read, so Cypress' default is used",
        everyFile,
        cypress.files,
      ),
    );
  }

  // Maestro web flows
  const flows = discoverMaestroFlows(rootDir, allFiles);
  if (flows.web.length > 0) {
    const left = flows.mobile > 0 ? `; ${flows.mobile} mobile flow(s) need a device and are not run` : "";
    push({
      ...makeSuite("maestro", 0.85, `Found Maestro web flows in .maestro/${left}`, allFiles, flows.web),
      supportsSharding: !flows.ordered,
    });
  }

  // 6. Python / pytest
  const allPyTests = allFiles.filter(isPythonTestFile);
  const testPaths = allPyTests.length > 0 ? pytestTestPaths(rootDir) : null;
  const scoped = testPaths ? allPyTests.filter((f) => underTestPaths(f, testPaths)) : allPyTests;
  // A `testpaths` that names nothing here is a stale config, not an empty suite.
  const pyTests = scoped.length > 0 ? scoped : allPyTests;
  if (
    fileSet.has("pyproject.toml") ||
    fileSet.has("pytest.ini") ||
    fileSet.has("conftest.py") ||
    pyTests.length > 0
  ) {
    const hasPyRoot =
      fileSet.has("pyproject.toml") ||
      fileSet.has("pytest.ini") ||
      fileSet.has("conftest.py");
    push(
      makeSuite(
        "pytest",
        hasPyRoot && pyTests.length > 0 ? 0.96 : 0.9,
        "Found Python test layout (pyproject.toml / pytest.ini / test_*.py)",
        allFiles,
        pyTests,
      ),
    );
  }

  // 7. Rust / Cargo
  const hasRootCargo = fileSet.has("Cargo.toml");
  const hasSubCargo = !hasRootCargo && allFiles.some((f) => f.endsWith("/Cargo.toml"));
  if (hasRootCargo || hasSubCargo) {
    const hasNextest = Boolean(Bun.which("cargo-nextest"));
    const kind: RunnerKind = hasNextest ? "cargo-nextest" : "cargo-test";
    push(
      makeSuite(
        kind,
        hasRootCargo ? 0.95 : 0.85,
        hasNextest
          ? "Found Cargo.toml and cargo-nextest binary"
          : "Found Cargo.toml",
        allFiles,
      ),
    );
  }

  // 8. Go
  const goPkgs = discoverTestsForRunner(allFiles, "go-test");
  if (fileSet.has("go.mod") || goPkgs.length > 0) {
    push(
      makeSuite(
        "go-test",
        fileSet.has("go.mod") ? 0.95 : 0.86,
        "Found go.mod / *_test.go files",
        allFiles,
        goPkgs,
      ),
    );
  }

  // 9. Java / Kotlin — Gradle
  const hasGradle =
    fileSet.has("build.gradle") ||
    fileSet.has("build.gradle.kts") ||
    fileSet.has("settings.gradle") ||
    fileSet.has("settings.gradle.kts") ||
    fileSet.has("gradlew");
  if (hasGradle) {
    push(
      makeSuite(
        "gradle",
        0.95,
        "Found Gradle build files (build.gradle / gradlew)",
        allFiles,
      ),
    );
  }

  // 10. Java / Kotlin — Maven
  if (fileSet.has("pom.xml") || fileSet.has("mvnw")) {
    push(
      makeSuite(
        "maven",
        0.95,
        "Found Maven build file (pom.xml / mvnw)",
        allFiles,
      ),
    );
  }

  // 11. C / C++ — CMake CTest or GoogleTest
  const cppTests = allFiles.filter(isCppTestFile);
  const hasCmake =
    fileSet.has("CMakeLists.txt") ||
    allFiles.some((f) => f.endsWith("/CMakeLists.txt"));
  const hasGtestSignal =
    cppTests.some((f) => {
      try {
        const txt = Fs.readFileSync(Path.join(rootDir, f), "utf-8");
        return txt.includes("gtest/gtest.h") || /\bTEST(?:_F)?\s*\(/.test(txt);
      } catch {
        return false;
      }
    });
  if (hasCmake) {
    push(
      makeSuite(
        "ctest",
        fileSet.has("CMakeLists.txt") ? 0.94 : 0.84,
        "Found CMakeLists.txt (CTest)",
        allFiles,
        cppTests,
      ),
    );
  }
  if (hasGtestSignal) {
    push(
      makeSuite(
        "gtest",
        hasCmake ? 0.89 : 0.93,
        "Found GoogleTest headers/macros (gtest/gtest.h)",
        allFiles,
        cppTests,
      ),
    );
  }

  // Swift packages (SwiftPM)
  if (fileSet.has("Package.swift")) {
    push(makeSuite("swift-test", 0.95, "Found Package.swift", allFiles, swiftTestFiles(rootDir, allFiles)));
  }

  // 12. Zig
  if (fileSet.has("build.zig") || fileSet.has("build.zig.zon")) {
    push(makeSuite("zig-test", 0.95, "Found build.zig", allFiles));
  }

  // 13. C# / .NET
  const hasDotnet = allFiles.some((f) => /\.(?:csproj|sln)$/.test(f));
  const tunit = hasDotnet ? findTUnit(rootDir, allFiles) : null;
  if (tunit) {
    push(makeSuite("tunit", 0.95, "Found a .csproj that references TUnit", allFiles, [...tunit.testFiles]));
  }
  if (hasDotnet) {
    // `dotnet test` can't run TUnit projects, so it only gets the tests of the others.
    const others = tunit ? allFiles.filter((f) => isDotnetTestFile(f) && !tunit.owns(f)) : undefined;
    if (others === undefined || hasOtherDotnetTests(rootDir, others)) {
      push(makeSuite("dotnet-test", 0.94, "Found .csproj / .sln", allFiles, others));
    }
  }

  // 14. Ruby / RSpec
  const rspecFiles = allFiles.filter(isRspecTestFile);
  if (fileSet.has(".rspec") || rspecFiles.length > 0) {
    push(
      makeSuite(
        "rspec",
        0.93,
        "Found RSpec layout (.rspec / *_spec.rb)",
        allFiles,
        rspecFiles,
      ),
    );
  }

  // Ruby / Minitest (beside RSpec when a repo has both: spec/ is RSpec's, test/ is Minitest's)
  if (allFiles.some(isMinitestFile)) {
    push(makeSuite("minitest", 0.93, "Found Ruby test files (test/**/*_test.rb / test_*.rb)", allFiles));
  }

  // 15. PHP / Pest, or PHPUnit. Never both: Pest runs the PHPUnit classes too.
  const phpTests = allFiles.filter(isPhpUnitTestFile);
  if (usesPest(rootDir)) {
    push(makeSuite("pest", 0.93, "Found Pest (composer.json / vendor/bin/pest / tests/Pest.php)", allFiles, pestTestFiles(rootDir, allFiles)));
  } else if (
    fileSet.has("phpunit.xml") ||
    fileSet.has("phpunit.xml.dist") ||
    phpTests.length > 0
  ) {
    push(
      makeSuite(
        "phpunit",
        0.93,
        "Found PHPUnit config / *Test.php",
        allFiles,
        phpTests,
      ),
    );
  }

  // 16. Odin
  const odinPkgs = odinTestPackages(rootDir, allFiles);
  if (odinPkgs.length > 0) {
    push(makeSuite("odin-test", 0.93, "Found @(test) procedures in .odin files", allFiles, odinPkgs));
  }

  // 17. Gleam. Projects for the JavaScript target often have a bun.lock too, for their npm packages.
  if (fileSet.has("gleam.toml")) {
    const hasTests = allFiles.some(isGleamTestFile);
    push(makeSuite("gleam", hasTests ? 0.97 : 0.9, "Found gleam.toml", allFiles));
  }

  // Roc
  const rocTests = rocTestFiles(rootDir, allFiles);
  if (rocTests.length > 0) {
    push(makeSuite("roc-test", 0.93, "Found expects in .roc files", allFiles, rocTests));
  }

  // 18. Dart / Flutter
  if (fileSet.has("pubspec.yaml")) {
    const kind = dartRunnerFor(rootDir);
    push(
      makeSuite(
        kind,
        0.95,
        kind === "flutter-test" ? "Found pubspec.yaml that uses the Flutter SDK" : "Found pubspec.yaml",
        allFiles,
        dartTestFiles(rootDir, kind),
      ),
    );
  }

  // MoonBit
  const moonManifest = moonbitManifest(rootDir);
  if (moonManifest) {
    push(makeSuite("moonbit", 0.95, `Found ${moonManifest}`, allFiles, moonbitPackages(rootDir)));
  }

  // Elixir / ExUnit
  if (isMixProject) {
    push({
      ...makeSuite("exunit", 0.95, "Found mix.exs", allFiles),
      ...elixirSuite(allFiles, (f) => readText(Path.join(rootDir, f))),
    });
  }

  // Mojo. Below pytest (0.9 or more) in a repo that also has Python tests.
  const mojoTests = mojoTestFiles(rootDir, allFiles);
  const usesMojo = declaresMojo(rootDir);
  if (mojoTests.length > 0 || (usesMojo && suites.length === 0)) {
    push(
      makeSuite(
        "mojo",
        usesMojo && pyTests.length === 0 ? 0.95 : 0.88,
        usesMojo ? "Found a Mojo dependency (pixi.toml / mojoproject.toml / pyproject.toml)" : "Found test_*.mojo files",
        allFiles,
        mojoTests,
      ),
    );
  }

  // Lean 4 / Lake
  const lean = leanSuite(rootDir, allFiles);
  if (lean) push({ ...makeSuite("lean", lean.testFiles.length > 0 ? 0.95 : 0.8, lean.reason, allFiles), ...lean });

  // Blood
  if (isBloodRoot(rootDir)) {
    const tests = bloodTestFiles(rootDir, allFiles);
    push(makeSuite("blood-test", tests.length > 0 ? 0.95 : 0.8, "Found a Blood manifest", allFiles, tests));
  }

  // Sort by highest confidence first, breaking ties by more discovered test files
  suites.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return b.testFiles.length - a.testFiles.length;
  });

  // Storybook stories run as vitest tests.
  const vitestAt = suites.findIndex((s) => s.kind === "vitest");
  const stories = vitestAt < 0 ? [] : storyTestFiles(rootDir, allFiles);
  if (stories.length > 0) {
    const vitest = suites[vitestAt]!;
    // When another runner owns the unit tests, vitest is here for the stories. Listing the unit
    // tests too would make the suites overlap, and a run would then leave the stories out.
    const outranked = suites.slice(0, vitestAt).some((s) => s.kind === "jest" || s.kind === "rstest" || s.kind === "bun" || s.kind === "node-test");
    const units = !outranked
      ? vitest.testFiles
      : override === "vitest"
        ? vitest.testFiles.filter((f) => /["']vitest["']/.test(readText(Path.join(rootDir, f)) ?? ""))
        : [];
    suites[vitestAt] = {
      ...vitest,
      reason: `${vitest.reason}, with Storybook stories`,
      testFiles: [...new Set([...units, ...stories])].sort(),
    };
  }

  if (suites.length === 0) {
    suites.push(
      makeSuite(
        "bun",
        0.7,
        "Defaulting to bun test (zero-config JS/TS runner)",
        allFiles,
      ),
    );
  }

  return suites;
};

const detectRunnerSync = (
  rootDir: string,
  override?: RunnerKind,
): DetectedRunner => {
  const suites = detectAllSuitesSync(rootDir, override);

  if (override) {
    const matched = suites.find((s) => s.kind === override);
    if (matched) {
      return {
        ...matched,
        confidence: 1,
        reason: `Explicit runner override (${matched.reason})`,
        suites,
      };
    }
    const allFiles = walkFiles(rootDir);
    const custom = makeSuite(
      override,
      1,
      "Explicit runner override",
      allFiles,
      override === "deno" ? denoTestFiles(rootDir, allFiles) : undefined,
    );
    return {
      ...custom,
      suites: [custom, ...suites],
    };
  }

  const primary = suites[0]!;
  return {
    ...primary,
    suites,
  };
};

const cppStemName = (rel: string): string =>
  Path.posix.basename(rel).replace(/\.(?:c|cc|cpp|cxx)$/, "");

/**
 * Runs `cmd` with a JUnit report written to a temporary file, then prints the report after the
 * runner's own output on stdout, keeping the runner's exit code. The report can't go straight
 * to /dev/stdout: that fails when stdout is a socket, as it is under Bun.spawn.
 */
const withJunitOnStdout = (cmd: ReadonlyArray<string>, reportArgs: string): Array<string> => [
  "sh",
  "-c",
  // A missing runner keeps the message a direct spawn gives (backend.ts), not the shell's.
  `command -v "$1" >/dev/null 2>&1 || { echo "[testfaf] $1 not found: install it to run these tests" >&2; exit 127; }; ` +
    `f=$(mktemp) || exit 1; "$@" ${reportArgs}; code=$?; cat "$f" 2>/dev/null; rm -f "$f"; exit $code`,
  "sh",
  ...cmd,
];

const buildShardCommandImpl: RunnerDetectorService["buildShardCommand"] = ({
  rootDir,
  runner,
  files,
  filter,
  shardIndex,
  shardCount,
  allFiles = true,
  jobs = 1,
}) => {
  const env: Record<string, string> = {
    CI: "1",
    TESTFAF_SHARD_INDEX: String(shardIndex),
    TESTFAF_SHARD_COUNT: String(shardCount),
  };

  switch (runner) {
    case "bun": {
      const cmd = ["bun", "test", ...files];
      if (filter) cmd.push("-t", filter);
      // Bun hides passing tests when it thinks an agent reads its output. testfaf reads it, and
      // needs each test's time for the per-file durations (`parseFileTimings`).
      return {
        cmd: withJunitOnStdout(cmd, '--reporter=junit --reporter-outfile="$f"'),
        env: { ...env, CLAUDECODE: "0", AGENT: "0" },
      };
    }
    case "vitest": {
      // The default reporter prints each file's time, even when vitest thinks an agent is reading.
      const cmd = [localBin(rootDir, "vitest"), "run", "--maxWorkers=1", "--reporter=default", ...files];
      if (files.length > 0) cmd.push(`--reporter=${VITEST_EXACT_FILES}`);
      if (files.some(isStoryFile)) cmd.push(`--reporter=${STORYBOOK_REPORTER}`);
      if (filter) cmd.push("-t", filter);
      // A second reporter: the default one still prints the per-file times.
      return { cmd: withJunitOnStdout(cmd, '--reporter=junit --outputFile.junit="$f"'), env };
    }
    case "playwright": {
      const cmd = [localBin(rootDir, "playwright"), "test", ...files];
      if (filter) cmd.push("-g", filter);
      return { cmd, env };
    }
    case "cypress": {
      const cmd = cypressCommand({ rootDir, bin: localBin(rootDir, "cypress"), files, filter });
      return { cmd, env };
    }
    case "jest": {
      const cmd = [localBin(rootDir, "jest"), "--runInBand", ...files];
      if (filter) cmd.push("-t", filter);
      return { cmd, env };
    }
    case "node-test": {
      // Before the files: node hands anything after them to the tests instead.
      const pattern = filter ? [`--test-name-pattern=${filter}`] : [];
      return { cmd: ["node", "--test", ...pattern, ...files], env };
    }
    case "rstest":
      return { cmd: [localBin(rootDir, "rstest"), ...rstestArgs(rootDir, files, filter)], env };
    case "maestro": {
      const maestro = maestroCommand({ rootDir, files, filter });
      return { cmd: maestro.cmd, env: { ...env, ...maestro.env } };
    }
    case "pytest": {
      const pytestCmd = ["pytest", "-q", ...files];
      if (filter) pytestCmd.push("-k", filter);
      // xunit1 is the JUnit flavour that names each test's file and line.
      const cmd = withJunitOnStdout(pytestCmd, '-o junit_family=xunit1 --junitxml="$f"');
      const own = editablePaths(rootDir);
      if (own.length > 0) {
        env.PYTHONPATH = [...own, ...(process.env.PYTHONPATH ? [process.env.PYTHONPATH] : [])].join(":");
      }
      return { cmd, env };
    }
    case "cargo-nextest": {
      const archivePath = Path.join(rootDir, "target", "nextest.tar.zst");
      const hasArchive = Fs.existsSync(archivePath);
      const cmd = [
        "cargo",
        "nextest",
        "run",
        ...(hasArchive ? ["--archive-file", archivePath] : []),
        "--no-tests=pass",
        "--partition",
        `count:${shardIndex + 1}/${shardCount}`,
      ];
      if (filter) cmd.push(filter);
      return { cmd, env };
    }
    case "cargo-test": {
      const cmd = ["cargo", "test"];
      if (filter) cmd.push(filter);
      return { cmd, env };
    }
    case "go-test": {
      const cmd = ["go", "test", "-v", ...(files.length > 0 ? files : ["./..."])];
      if (filter) cmd.push("-run", filter);
      return { cmd, env };
    }
    case "gradle": {
      const bin = Fs.existsSync(Path.join(rootDir, "gradlew"))
        ? "./gradlew"
        : "gradle";
      const cmd = [bin, "test", "--no-daemon"];
      if (filter) {
        cmd.push("--tests", filter);
      } else {
        for (const pattern of gradleTestPatterns(rootDir, files)) cmd.push("--tests", pattern);
      }
      return { cmd: jvmCommand("gradle", cmd, shardCount), env };
    }
    case "maven": {
      const bin = Fs.existsSync(Path.join(rootDir, "mvnw")) ? "./mvnw" : "mvn";
      // A module with none of these classes passes: the second name is for Surefire before 3.0.
      const cmd = [bin, "test", "-B", "-Dsurefire.failIfNoSpecifiedTests=false", "-DfailIfNoTests=false"];
      if (filter) {
        cmd.push(`-Dtest=${filter}`);
      } else if (files.length > 0) {
        cmd.push(`-Dtest=${mavenTestPatterns(rootDir, files).join(",")}`);
      }
      return { cmd: jvmCommand("maven", cmd, shardCount), env };
    }
    case "ctest":
    case "gtest": {
      const stems = files.map(cppStemName);
      const picked = runner === "ctest" ? stems.join("|") : stems.map((s) => `*${s}*`).join(":");
      return {
        cmd: cppCommand({ runner, filter: filter ?? (allFiles ? undefined : picked), jobs }),
        env,
      };
    }
    case "swift-test": {
      const suite = allFiles ? swiftTestFiles(rootDir, walkFiles(rootDir)) : null;
      return { cmd: swiftCommand(swiftSelection({ rootDir, files, suite, filter })), env };
    }
    case "zig-test": {
      const cmd = Fs.existsSync(Path.join(rootDir, "build.zig"))
        ? ["zig", "build", "test"]
        : ["zig", "test", ...(files[0] ? [files[0]] : [])];
      return { cmd, env };
    }
    case "dotnet-test": {
      const cmd = ["dotnet", "test", "--nologo"];
      if (filter) {
        cmd.push("--filter", filter);
      } else if (files.length > 0) {
        const expr = files
          .map((f) => `FullyQualifiedName~${Path.posix.basename(f, ".cs")}`)
          .join("|");
        cmd.push("--filter", expr);
      }
      const tunit = findTUnit(rootDir, walkFiles(rootDir));
      return { cmd: tunit ? besideTUnit(tunit, files, cmd) : cmd, env };
    }
    case "tunit":
      return {
        cmd: tunitCommand({
          rootDir,
          projects: findTUnit(rootDir, walkFiles(rootDir))?.projects ?? [],
          files: allFiles ? undefined : files,
          filter,
          jobs,
        }),
        // The summary is read, so it has to be in English.
        env: { ...env, DOTNET_CLI_UI_LANGUAGE: "en", DOTNET_NOLOGO: "1", MSBUILDDISABLENODEREUSE: "1" },
      };
    case "rspec": {
      const cmd = ["bundle", "exec", "rspec", ...files];
      if (filter) cmd.push("-e", filter);
      return { cmd, env };
    }
    case "minitest": {
      const mt = minitestCommand({ rootDir, files, ...(filter !== undefined ? { filter } : {}) });
      return { cmd: mt.cmd, env: { ...env, ...mt.env } };
    }
    case "mojo":
      return { cmd: mojoCommand({ rootDir, files, filter }), env };
    case "phpunit":
      return { cmd: phpunitCommand(rootDir, files, filter), env };
    case "pest":
      return { cmd: pestCommand(rootDir, files, filter), env };
    case "deno":
      return { cmd: denoCommand(rootDir, files, filter), env: { ...env, DENO_NO_UPDATE_CHECK: "1" } };
    case "odin-test":
      return { cmd: odinCommand({ rootDir, packages: files, filter, threads: jobs / shardCount }), env };
    case "gleam":
      return { cmd: gleamCommand(filter !== undefined || !allFiles), env };
    case "roc-test":
      return { cmd: rocCommand(files, filter), env };
    case "dart-test":
    case "flutter-test":
      return { cmd: dartCommand({ runner, files, filter, jobs }), env };
    case "moonbit":
      return { cmd: moonbitCommand(files, filter), env };
    case "exunit": {
      // Phoenix projects name the test database after this, so shards do not share one.
      if (shardCount > 1) env.MIX_TEST_PARTITION = String(shardIndex + 1);
      const { supportsSharding } = elixirSuite([], (f) => readText(Path.join(rootDir, f)));
      return { cmd: elixirCommand(supportsSharding ? files : [], filter), env };
    }
    case "lean":
      return { cmd: leanCommand({ rootDir, files, allFiles, filter }), env };
    case "blood-test":
      // testfaf has its own cache: a run it asks for, such as a flake rerun, has to be a real one.
      env.BLOOD_NO_VERDICT_CACHE = "1";
      return { cmd: bloodCommand({ files, allFiles, filter }), env };
  }
};

const parseOutputImpl: RunnerDetectorService["parseOutput"] = (
  runner,
  stdout,
  stderr,
  exitCode,
) => {
  if (runner === "mojo") return parseMojoOutput(Bun.stripANSI(stdout), Bun.stripANSI(stderr), exitCode);
  if (runner === "lean") return parseLean(Bun.stripANSI(stdout), Bun.stripANSI(stderr), exitCode);

  const combined = Bun.stripANSI(`${stdout}\n${stderr}`);

  if (runner === "blood-test") return parseBlood(combined, exitCode);

  if (runner === "node-test") {
    // Summary lines: "ℹ pass 3" on a terminal, "# pass 3" in older versions.
    const count = (word: string) => [...combined.matchAll(new RegExp(`^(?:ℹ|#) ${word} (\\d+)$`, "gm"))].at(-1)?.[1];
    if (count("pass") !== undefined) {
      const failed = Number(count("fail") ?? 0) + Number(count("cancelled") ?? 0);
      // Node counts a file in which no test ran as one passed test, named after the file.
      const emptyFiles = combined.match(/^(?:✔|ok \d+ -) \S+\.[cm]?[jt]sx?(?: \(.*)?$/gm)?.length ?? 0;
      return {
        passed: Math.max(0, Number(count("pass")) - emptyFiles),
        failed: failed || (exitCode === 0 ? 0 : 1),
        skipped: Number(count("skipped") ?? 0) + Number(count("todo") ?? 0),
      };
    }
  }

  if (runner === "bun") {
    const passMatch = combined.match(/(\d+)\s+pass\b/);
    const failMatch = combined.match(/(\d+)\s+fail\b/);
    const skipMatch = combined.match(/(\d+)\s+skip\b/);
    return {
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : exitCode === 0 ? 0 : 1,
      skipped: skipMatch ? Number(skipMatch[1]) : 0,
    };
  }

  if (runner === "vitest" || runner === "jest") {
    // vitest's summary when no file had a test, e.g. stories all tagged "!test".
    if (/^\s*Tests\s+no tests\s*$/m.test(combined)) return { passed: 0, failed: exitCode === 0 ? 0 : 1, skipped: 0 };
    // The last such line is the summary; tests can print lines that look alike.
    const testsLine = [...combined.matchAll(/^\s*Tests:?\s+(\d+ [^\n]+)$/gm)].at(-1)?.[1] ?? combined;
    const passed = Number(testsLine.match(/(\d+)\s+passed/i)?.[1] ?? 0);
    const failed = Number(testsLine.match(/(\d+)\s+failed/i)?.[1] ?? 0);
    const skipped = Number(
      testsLine.match(/(\d+)\s+(?:skipped|pending|todo)/i)?.[1] ?? 0,
    );
    return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
  }

  if (runner === "rstest") return parseRstestCounts(combined, exitCode);

  if (runner === "pytest") {
    // An expected failure (xfail) ran and did what it should.
    const passed = [...combined.matchAll(/(\d+)\s+(?:passed|xfailed|xpassed)/gi)].reduce((n, m) => n + Number(m[1]), 0);
    const failed = Number(combined.match(/(\d+)\s+(?:failed|error)/i)?.[1] ?? 0);
    const skipped = Number(combined.match(/(\d+)\s+skipped/i)?.[1] ?? 0);
    return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
  }

  if (runner === "cargo-test") {
    // One "test result:" line per test program, often starting with one that has no tests.
    const lines = [...combined.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/g)];
    if (lines.length > 0) {
      const sum = (i: number) => lines.reduce((n, m) => n + Number(m[i]), 0);
      return { passed: sum(1), failed: sum(2) || (exitCode === 0 ? 0 : 1), skipped: sum(3) };
    }
  }

  if (runner === "go-test") {
    const passed = (combined.match(/--- PASS:/g) ?? []).length;
    const failed = (combined.match(/--- FAIL:/g) ?? []).length;
    const skipped = (combined.match(/--- SKIP:/g) ?? []).length;
    return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
  }

  if (runner === "gradle" || runner === "maven") {
    const counts = parseJvmCounts(runner, combined, exitCode);
    if (counts) return counts;
  }

  if (runner === "ctest") {
    // e.g. "100% tests passed, 0 tests failed out of 12"
    // Newer versions drop the middle when nothing failed: "100% tests passed out of 12"
    const clean = combined.match(/100% tests passed out of (\d+)/i);
    if (clean) return { passed: Number(clean[1]), failed: 0, skipped: 0 };
    const m = combined.match(/(\d+)\s+tests?\s+failed\s+out\s+of\s+(\d+)/i);
    if (m) {
      const failed = Number(m[1]);
      const total = Number(m[2]);
      return { passed: Math.max(0, total - failed), failed, skipped: 0 };
    }
  }

  if (runner === "gtest") {
    // e.g. "[  PASSED  ] 8 tests." / "[  FAILED  ] 1 test", once for every test program.
    const sum = (word: string) =>
      [...combined.matchAll(new RegExp(`\\[\\s*${word}\\s*\\]\\s*(\\d+)\\s+tests?`, "gi"))].reduce(
        (total, m) => total + Number(m[1]),
        0,
      );
    const passed = sum("PASSED");
    const failed = sum("FAILED");
    const skipped = sum("SKIPPED");
    if (passed || failed || skipped) {
      return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
    }
  }

  if (runner === "maestro") return parseMaestroCounts(combined, exitCode);

  if (runner === "playwright") {
    // Summary lines such as "  3 passed (1.2s)", "  1 flaky", "  2 skipped". A flaky test passed on a retry.
    const count = (word: string) => Number(combined.match(new RegExp(`^\\s*(\\d+) ${word}\\b`, "m"))?.[1] ?? 0);
    const passed = count("passed") + count("flaky");
    const failed = count("failed");
    const skipped = count("skipped") + count("did not run");
    if (passed || failed || skipped) {
      return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
    }
  }

  if (runner === "cypress") return parseCypressCounts(combined, exitCode);
  if (runner === "tunit") return parseTUnit(combined, exitCode);

  if (runner === "dotnet-test") {
    // A filter that matches nothing, or an assembly without tests, ends with exit code 0.
    if (/No test matches the given testcase filter|No test is available in/i.test(combined)) {
      return { passed: 0, failed: exitCode === 0 ? 0 : 1, skipped: 0 };
    }
    const passed = Number(combined.match(/Passed:\s*(\d+)/i)?.[1] ?? 0);
    const failed = Number(combined.match(/Failed:\s*(\d+)/i)?.[1] ?? 0);
    const skipped = Number(combined.match(/Skipped:\s*(\d+)/i)?.[1] ?? 0);
    if (passed || failed || skipped) {
      return { passed, failed: failed || (exitCode === 0 ? 0 : 1), skipped };
    }
  }

  if (runner === "rspec") {
    const m = combined.match(/(\d+)\s+examples?,\s*(\d+)\s+failures?(?:,\s*(\d+)\s+pending)?/i);
    if (m) {
      const total = Number(m[1]);
      const failed = Number(m[2]);
      const skipped = Number(m[3] ?? 0);
      return { passed: Math.max(0, total - failed - skipped), failed, skipped };
    }
  }

  if (runner === "deno") return parseDenoCounts(combined, exitCode);
  if (runner === "minitest") return parseMinitest(combined, exitCode);
  if (runner === "pest") return parsePestOutput(combined, exitCode);

  if (runner === "phpunit") {
    const counts = parsePhpunitCounts(combined, exitCode);
    if (counts) return counts;
  }

  if (runner === "odin-test") return odinCounts(combined, exitCode);
  if (runner === "gleam") {
    const counts = gleamCounts(combined);
    // A test program without a summary is one test. A crash after the summary is still a failure.
    if (!counts) return { passed: exitCode === 0 ? 1 : 0, failed: exitCode === 0 ? 0 : 1, skipped: 0 };
    return { ...counts, failed: counts.failed || (exitCode === 0 ? 0 : 1) };
  }
  if (runner === "moonbit") return parseMoonbit(Bun.stripANSI(stdout), exitCode);
  if (runner === "swift-test") return parseSwiftOutput(combined, exitCode);
  if (runner === "exunit") return parseExUnit(combined, exitCode);

  if (runner === "roc-test") return parseRocOutput(combined, exitCode);
  if (runner === "dart-test" || runner === "flutter-test") {
    const counts = exitCode === DART_NO_TESTS ? { passed: 0, failed: 0, skipped: 0 } : parseDartCounts(combined);
    if (counts) return { ...counts, failed: counts.failed || (exitCode === 0 || exitCode === DART_NO_TESTS ? 0 : 1) };
  }

  const passedMatch = combined.match(/(\d+)\s+(?:passed|ok)\b/i)?.[1];
  const failedMatch = combined.match(/(\d+)\s+failed\b/i)?.[1];
  const skipped = Number(combined.match(/(\d+)\s+skipped\b/i)?.[1] ?? 0);
  // With no counts at all, exit code 0 stands for one passed test (gradle without test
  // logging, zig build test). Once any count is printed, a missing "passed" means none passed.
  const counted = passedMatch !== undefined || failedMatch !== undefined || skipped > 0;
  const passed = Number(passedMatch ?? (exitCode === 0 && !counted ? 1 : 0));
  const failed = Number(failedMatch ?? (exitCode === 0 ? 0 : 1));
  return { passed, failed, skipped };
};

export const RunnerDetectorLive = Layer.succeed(RunnerDetector, {
  detect: (rootDir, override) =>
    Effect.sync(() => ({
      ...detectRunnerSync(rootDir, override),
      ...(override ? { chosen: true } : {}),
    })),
  buildShardCommand: buildShardCommandImpl,
  parseOutput: parseOutputImpl,
});
