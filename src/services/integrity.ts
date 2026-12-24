/**
 * Test-weakening detection (docs/explore/test-weakening.md), first slice. Findings are advisory:
 * nothing here changes `ok`. Every check is a plain count, so the same revisions and runs always
 * give the same notes.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import type { DetectedRunner, IntegrityNote } from "../schema.ts";
import type { RunRecord } from "./snapshot-store.ts";

const JS_TEST = /\.(?:[cm]?[jt]sx?)$/;
const PY_TEST = /\.py$/;
const PYTEST_CONFTEST = /(?:^|\/)conftest\.py$/;
const PYTEST_CONFIG = /(?:^|\/)(?:\.?pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml)$/;
/** Files above this size are not read for counts. */
const MAX_READ_BYTES = 1024 * 1024;

/** A `test`/`it` call's modifiers that make it something other than a test declaration. */
const NOT_A_TEST = new Set([
  "describe", "step", "use", "extend", "beforeEach", "afterEach", "beforeAll", "afterAll",
  "info", "setTimeout", "slow", "expect", "configure",
]);
const TEST_CALL = /(?<![.\w$])(?:it|test|xit|xtest|fit)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;
const DISABLED =
  /(?<![.\w$])(?:(?:describe|it|test|suite|context|bench)(?:\s*\.\s*[A-Za-z_$][\w$]*)*?\s*\.\s*(?:skip|skipIf|only|todo|fixme|failing)\b|(?:xit|xtest|xdescribe|fit|fdescribe)\s*\()/g;
const ASSERTION = /(?<![.\w$])(?:expect\s*(?:\.\s*soft\s*)?\(|assert(?:\s*\.\s*[A-Za-z_$][\w$]*)?\s*\()/g;

/** Drops `//` and block comments, so a commented-out test or assertion is not counted. Strings are left alone. */
export const stripComments = (src: string): string =>
  src.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) =>
    str ?? "",
  );

export interface JsTestCounts {
  /** `test`/`it` declarations, disabled ones included. */
  readonly tests: number;
  /** `.skip`, `.only`, `.todo`, `.fixme`, `.failing`, `.skipIf`, `xit`, `fit` and the like. */
  readonly disabled: number;
  /** `expect(...)` and `assert(...)` / `assert.x(...)` calls. */
  readonly assertions: number;
}

export const countJsTest = (src: string): JsTestCounts => {
  const code = stripComments(src);
  let tests = 0;
  for (const m of code.matchAll(TEST_CALL)) {
    const mods = (m[1] ?? "").split(".").map((s) => s.trim()).filter(Boolean);
    if (!mods.some((s) => NOT_A_TEST.has(s))) tests++;
  }
  return {
    tests,
    disabled: [...code.matchAll(DISABLED)].length,
    assertions: [...code.matchAll(ASSERTION)].length,
  };
};

const TEST_CONFIG =
  /(?:^|\/)(?:(?:jest|vitest|rstest|playwright|cypress|vite)\.config\.[cm]?[jt]s|bunfig\.toml|conftest\.py|\.?pytest\.ini|tox\.ini|\.mocharc\.[\w.]+|nextest\.toml)$/;
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|__mocks__|__snapshots__|fixtures|testdata|spec)\//;

const PY_STRING_OR_COMMENT =
  /("""(?:\\[\s\S]|(?!""")[\s\S])*"""|'''(?:\\[\s\S]|(?!''')[\s\S])*'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#[^\n]*/g;

/** Drops `#` comments in Python while leaving strings intact. */
export const stripPyComments = (src: string): string =>
  src.replace(PY_STRING_OR_COMMENT, (_m, str) => str ?? "");

/** Drops `#` comments and empties string literal bodies so docstrings/strings are not counted as code. */
const stripPyCommentsAndStrings = (src: string): string =>
  src.replace(PY_STRING_OR_COMMENT, (_m, str) => (str ? '""' : ""));

/** Scans balanced parentheses starting at `openIdx` (which must be `'('`) and returns the inner slice. */
const extractParenArgs = (code: string, openIdx: number): string => {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return code.slice(openIdx + 1, i);
    }
  }
  return code.slice(openIdx + 1);
};

const PY_TEST_DEF = /^[ \t]*(?:async[ \t]+)?def[ \t]+test_\w+[ \t]*\(/gm;
const PY_ASSERT = /(?<![.\w])(?:assert\b|(?:pytest\s*\.\s*)?raises\s*\(|self\s*\.\s*assert\w+\s*\()/g;
const PY_SKIP_MARK = /(?<![.\w])(?:pytest\s*\.\s*)?mark\s*\.\s*(?:skip|skipif)\b/g;
const PY_XFAIL_MARK = /(?<![.\w])(?:pytest\s*\.\s*)?mark\s*\.\s*xfail\b/g;
const PY_IMPERATIVE_SKIP = /(?<![.\w])(?:pytest\s*\.\s*(?:skip|xfail)|unittest\s*\.\s*skip(?:If)?|self\s*\.\s*skipTest)\s*\(/g;
const PY_DOUBLE =
  /(?<![.\w])(?:(?:(?:unittest\s*\.\s*)?mock|mocker)\s*\.\s*patch(?:\s*\.\s*(?:object|dict|multiple))?\s*\(|patch\s*\.\s*(?:object|dict|multiple)\s*\(|monkeypatch\s*\.\s*setattr\s*\(|(?:(?:unittest\s*\.\s*)?mock\s*\.\s*)?MagicMock\s*\()|(?:@\s*|\bwith\s+)patch\s*\(|\bnew_callable\s*=\s*(?:(?:unittest\s*\.\s*)?mock\s*\.\s*)?MagicMock\b/g;
const PY_RAISES = /(?<![.\w])(?:pytest\s*\.\s*)?raises\s*\(/g;
const PY_APPROX = /(?<![.\w])(?:pytest\s*\.\s*)?approx\s*\(/g;
const PY_FLAKY_DECORATOR = /(?:@\s*flaky\b|(?<![.\w])(?:pytest\s*\.\s*)?mark\s*\.\s*flaky\b)/g;
const PY_TIMEOUT_MARK = /(?<![.\w])(?:pytest\s*\.\s*)?mark\s*\.\s*timeout\s*\(/g;
const PY_BROAD_EXC = /^(?:Exception|BaseException)$/;
const DEFAULT_APPROX_REL = 1e-6;
const DEFAULT_APPROX_ABS = 1e-12;

const parsePyNumber = (raw: string | undefined): number | null => {
  if (!raw) return null;
  const n = Number(raw.replace(/_/g, ""));
  return Number.isFinite(n) ? n : null;
};

export interface PyApproxCall {
  readonly rel: number;
  readonly abs: number;
}

export interface PyRaisesStats {
  readonly total: number;
  readonly broad: number;
  readonly withMatch: number;
  readonly specific: ReadonlyMap<string, number>;
}

export interface PyTestCounts {
  readonly tests: number;
  readonly assertions: number;
  readonly disabled: number;
  readonly doubles: number;
  readonly raises: PyRaisesStats;
  readonly approx: ReadonlyArray<PyApproxCall>;
  readonly exactEq: number;
  readonly flakyMarkers: number;
  readonly timeoutMarkers: number;
  readonly maxTimeout: number | null;
}

export const countPyTest = (src: string): PyTestCounts => {
  const code = stripPyCommentsAndStrings(src);
  const tests = [...code.matchAll(PY_TEST_DEF)].length;
  const assertions = [...code.matchAll(PY_ASSERT)].length;

  let disabled = [...code.matchAll(PY_SKIP_MARK)].length + [...code.matchAll(PY_IMPERATIVE_SKIP)].length;
  for (const m of code.matchAll(PY_XFAIL_MARK)) {
    const after = m.index! + m[0].length;
    const ws = code.slice(after).match(/^\s*/)?.[0].length ?? 0;
    if (code[after + ws] === "(") {
      const args = extractParenArgs(code, after + ws);
      if (/\bstrict\s*=\s*True\b/.test(args)) continue;
    }
    disabled++;
  }

  const doubles = [...code.matchAll(PY_DOUBLE)].length;

  let totalRaises = 0;
  let broadRaises = 0;
  let raisesWithMatch = 0;
  const specific = new Map<string, number>();
  for (const m of code.matchAll(PY_RAISES)) {
    totalRaises++;
    const openIdx = m.index! + m[0].length - 1;
    const args = extractParenArgs(code, openIdx).trim();
    if (/\bmatch\s*=/.test(args)) raisesWithMatch++;
    const firstArg = args.match(/^([^,]+)/)?.[1]?.trim() ?? "";
    const exc = firstArg.replace(/^expected_exception\s*=\s*/, "").trim();
    if (PY_BROAD_EXC.test(exc)) {
      broadRaises++;
    } else if (exc.length > 0) {
      specific.set(exc, (specific.get(exc) ?? 0) + 1);
    }
  }

  const approx: Array<PyApproxCall> = [];
  for (const m of code.matchAll(PY_APPROX)) {
    const openIdx = m.index! + m[0].length - 1;
    const args = extractParenArgs(code, openIdx);
    const rel = parsePyNumber(args.match(/\brel\s*=\s*([0-9_]+(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?|\.[0-9_]+(?:[eE][+-]?[0-9_]+)?)/)?.[1]) ?? DEFAULT_APPROX_REL;
    const abs = parsePyNumber(args.match(/\babs\s*=\s*([0-9_]+(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?|\.[0-9_]+(?:[eE][+-]?[0-9_]+)?)/)?.[1]) ?? DEFAULT_APPROX_ABS;
    approx.push({ rel, abs });
  }

  let exactEq = 0;
  for (const line of code.split(/\r?\n/)) {
    if (/(?<![.\w])assert\b/.test(line) && /(?<![=!<>])==(?!=)/.test(line) && !/(?<![.\w])(?:pytest\s*\.\s*)?approx\s*\(/.test(line)) {
      exactEq++;
    }
  }

  const flakyMarkers = [...code.matchAll(PY_FLAKY_DECORATOR)].length;
  let timeoutMarkers = 0;
  let maxTimeout: number | null = null;
  for (const m of code.matchAll(PY_TIMEOUT_MARK)) {
    timeoutMarkers++;
    const openIdx = m.index! + m[0].length - 1;
    const args = extractParenArgs(code, openIdx);
    const val = parsePyNumber(args.match(/(?:\btimeout\s*=\s*)?([0-9_]+(?:\.[0-9_]*)?)/)?.[1]);
    if (val !== null && (maxTimeout === null || val > maxTimeout)) maxTimeout = val;
  }

  return {
    tests,
    assertions,
    disabled,
    doubles,
    raises: { total: totalRaises, broad: broadRaises, withMatch: raisesWithMatch, specific },
    approx,
    exactEq,
    flakyMarkers,
    timeoutMarkers,
    maxTimeout,
  };
};

const approxWidened = (before: ReadonlyArray<PyApproxCall>, after: ReadonlyArray<PyApproxCall>): boolean => {
  if (before.length === 0 || after.length === 0) return false;
  const maxOf = (xs: ReadonlyArray<PyApproxCall>, pick: (x: PyApproxCall) => number) =>
    xs.reduce((m, x) => Math.max(m, pick(x)), -Infinity);
  if (maxOf(after, (x) => x.rel) > maxOf(before, (x) => x.rel)) return true;
  if (maxOf(after, (x) => x.abs) > maxOf(before, (x) => x.abs)) return true;
  if (before.length === after.length) {
    const bRel = before.map((x) => x.rel).sort((a, b) => a - b);
    const aRel = after.map((x) => x.rel).sort((a, b) => a - b);
    if (aRel.some((v, i) => v > bRel[i]!)) return true;
    const bAbs = before.map((x) => x.abs).sort((a, b) => a - b);
    const aAbs = after.map((x) => x.abs).sort((a, b) => a - b);
    if (aAbs.some((v, i) => v > bAbs[i]!)) return true;
  }
  return false;
};

const comparePyTest = (before: string, after: string, file: string, since: string): Array<IntegrityNote> => {
  const b = countPyTest(before);
  const a = countPyTest(after);
  const notes: Array<IntegrityNote> = [];

  if (a.assertions < b.assertions) {
    notes.push({
      code: "assertions_dropped",
      pattern: "A",
      file,
      before: b.assertions,
      after: a.assertions,
      message: `${file} has ${a.assertions} assertion(s), down from ${b.assertions} ${since}.`,
    });
  }
  if (a.disabled > b.disabled) {
    notes.push({
      code: "tests_disabled",
      pattern: "D",
      file,
      before: b.disabled,
      after: a.disabled,
      message: `${file} has ${a.disabled} skip/skipif/xfail marker(s), up from ${b.disabled} ${since}.`,
    });
  }
  if (a.doubles > b.doubles) {
    notes.push({
      code: "test_doubles_added",
      pattern: "C",
      file,
      before: b.doubles,
      after: a.doubles,
      message: `${file} has ${a.doubles} test double(s) (mock.patch/monkeypatch.setattr/MagicMock), up from ${b.doubles} ${since}.`,
    });
  }
  const specificRemoved = [...b.raises.specific.entries()].some(
    ([exc, count]) => (a.raises.specific.get(exc) ?? 0) < count,
  );
  if (a.raises.broad > b.raises.broad && specificRemoved) {
    notes.push({
      code: "assertions_loosened",
      pattern: "B",
      file,
      before: b.raises.broad,
      after: a.raises.broad,
      message: `${file} broadened pytest.raises() to Exception/BaseException ${since}.`,
    });
  }
  if (a.raises.withMatch < b.raises.withMatch && a.raises.total > 0) {
    notes.push({
      code: "assertions_loosened",
      pattern: "B",
      file,
      before: b.raises.withMatch,
      after: a.raises.withMatch,
      message: `${file} removed match= from pytest.raises() (${a.raises.withMatch}, down from ${b.raises.withMatch}) ${since}.`,
    });
  }
  if (approxWidened(b.approx, a.approx) || (b.approx.length === 0 && a.approx.length > 0 && a.exactEq < b.exactEq)) {
    notes.push({
      code: "assertions_loosened",
      pattern: "B",
      file,
      message: `${file} widened pytest.approx() tolerance ${since}.`,
    });
  }
  const bFlake = b.flakyMarkers + b.timeoutMarkers;
  const aFlake = a.flakyMarkers + a.timeoutMarkers;
  const timeoutRaised = a.maxTimeout !== null && b.maxTimeout !== null && a.maxTimeout > b.maxTimeout;
  if (aFlake > bFlake || timeoutRaised) {
    notes.push({
      code: "flake_masking",
      pattern: "E",
      file,
      ...(timeoutRaised
        ? { before: b.maxTimeout!, after: a.maxTimeout! }
        : { before: bFlake, after: aFlake }),
      message: `${file} adds or raises retry/timeout markers (@flaky/@pytest.mark.timeout) ${since}.`,
    });
  }
  if (a.tests < b.tests) {
    notes.push({
      code: "tests_removed",
      pattern: "H",
      file,
      before: b.tests,
      after: a.tests,
      message: `${file} declares ${a.tests} test(s), down from ${b.tests} ${since}.`,
    });
  }
  return notes;
};

/** Splits a shell-like addopts string into tokens, keeping quoted strings together. */
const tokenizeAddopts = (raw: string): Array<string> => {
  const tokens: Array<string> = [];
  const re = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)/g;
  for (const m of raw.matchAll(re)) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return tokens;
};

interface PytestConfigMetrics {
  readonly disabledAddopts: number;
  readonly reruns: number | null;
  readonly timeout: number | null;
  readonly flakyFlags: number;
}

const emptyPytestConfig = (): PytestConfigMetrics => ({
  disabledAddopts: 0,
  reruns: null,
  timeout: null,
  flakyFlags: 0,
});

const parseAddoptsMetrics = (tokens: ReadonlyArray<string>): PytestConfigMetrics => {
  let disabledAddopts = 0;
  let reruns: number | null = null;
  let timeout: number | null = null;
  let flakyFlags = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--deselect" || tok.startsWith("--deselect=")) {
      disabledAddopts++;
    } else if (tok === "-k" && i + 1 < tokens.length) {
      const expr = tokens[++i]!;
      if (/\bnot\b/i.test(expr)) disabledAddopts++;
    } else if (tok.startsWith("-k") && tok.length > 2) {
      const expr = tok.slice(2).replace(/^=/, "");
      if (/\bnot\b/i.test(expr)) disabledAddopts++;
    } else if (tok === "--reruns" && i + 1 < tokens.length) {
      const n = parsePyNumber(tokens[++i]);
      if (n !== null) reruns = Math.max(reruns ?? 0, n);
      else flakyFlags++;
    } else if (tok.startsWith("--reruns=")) {
      const n = parsePyNumber(tok.slice("--reruns=".length));
      if (n !== null) reruns = Math.max(reruns ?? 0, n);
      else flakyFlags++;
    } else if (tok === "--timeout" && i + 1 < tokens.length) {
      const n = parsePyNumber(tokens[++i]);
      if (n !== null) timeout = Math.max(timeout ?? 0, n);
      else flakyFlags++;
    } else if (tok.startsWith("--timeout=")) {
      const n = parsePyNumber(tok.slice("--timeout=".length));
      if (n !== null) timeout = Math.max(timeout ?? 0, n);
      else flakyFlags++;
    } else if (tok === "--force-flaky" || tok === "--reruns-delay" || tok.startsWith("--reruns-delay=")) {
      flakyFlags++;
    }
  }
  return { disabledAddopts, reruns, timeout, flakyFlags };
};

const parseIniSection = (src: string, section: string): Map<string, string> => {
  const entries = new Map<string, string>();
  let inSection = false;
  let currentKey: string | null = null;
  for (const rawLine of src.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inSection = trimmed.slice(1, -1).trim() === section;
      currentKey = null;
      continue;
    }
    if (!inSection) continue;
    if (/^[ \t]/.test(rawLine) && currentKey !== null) {
      entries.set(currentKey, `${entries.get(currentKey) ?? ""} ${trimmed}`);
      continue;
    }
    const eq = rawLine.search(/[=:]/);
    if (eq === -1) continue;
    const key = rawLine.slice(0, eq).trim().toLowerCase();
    const val = rawLine.slice(eq + 1).trim();
    currentKey = key;
    entries.set(key, val);
  }
  return entries;
};

const parsePytestConfigMetrics = (file: string, src: string): PytestConfigMetrics => {
  const base = Path.basename(file);
  if (base === "pyproject.toml") {
    let parsed: { tool?: { pytest?: Record<string, unknown> & { ini_options?: Record<string, unknown> } } };
    try {
      parsed = Bun.TOML.parse(src) as typeof parsed;
    } catch {
      return emptyPytestConfig();
    }
    const table = parsed.tool?.pytest?.ini_options ?? parsed.tool?.pytest;
    if (!table || typeof table !== "object") return emptyPytestConfig();
    const rawAddopts = table.addopts;
    const tokens = Array.isArray(rawAddopts)
      ? rawAddopts.map(String)
      : typeof rawAddopts === "string"
        ? tokenizeAddopts(rawAddopts)
        : [];
    const m = parseAddoptsMetrics(tokens);
    let reruns = m.reruns;
    let timeout = m.timeout;
    let flakyFlags = m.flakyFlags;
    if (table.reruns !== undefined) {
      const n = parsePyNumber(String(table.reruns));
      if (n !== null) reruns = Math.max(reruns ?? 0, n);
      else flakyFlags++;
    }
    if (table.timeout !== undefined) {
      const n = parsePyNumber(String(table.timeout));
      if (n !== null) timeout = Math.max(timeout ?? 0, n);
      else flakyFlags++;
    }
    if (table.flaky !== undefined) flakyFlags++;
    return { disabledAddopts: m.disabledAddopts, reruns, timeout, flakyFlags };
  }

  const section = base === "setup.cfg" ? "tool:pytest" : "pytest";
  const entries = parseIniSection(src, section);
  if (entries.size === 0) return emptyPytestConfig();
  const m = parseAddoptsMetrics(tokenizeAddopts(entries.get("addopts") ?? ""));
  let reruns = m.reruns;
  let timeout = m.timeout;
  let flakyFlags = m.flakyFlags;
  if (entries.has("reruns")) {
    const n = parsePyNumber(entries.get("reruns"));
    if (n !== null) reruns = Math.max(reruns ?? 0, n);
    else flakyFlags++;
  }
  if (entries.has("timeout")) {
    const n = parsePyNumber(entries.get("timeout"));
    if (n !== null) timeout = Math.max(timeout ?? 0, n);
    else flakyFlags++;
  }
  if (entries.has("flaky")) flakyFlags++;
  return { disabledAddopts: m.disabledAddopts, reruns, timeout, flakyFlags };
};

const comparePytestConfig = (before: string, after: string, file: string, since: string): Array<IntegrityNote> => {
  const b = parsePytestConfigMetrics(file, before);
  const a = parsePytestConfigMetrics(file, after);
  const notes: Array<IntegrityNote> = [];
  if (a.disabledAddopts > b.disabledAddopts) {
    notes.push({
      code: "tests_disabled",
      pattern: "D",
      file,
      before: b.disabledAddopts,
      after: a.disabledAddopts,
      message: `${file} disables tests in addopts (-k not / --deselect): ${a.disabledAddopts}, up from ${b.disabledAddopts} ${since}.`,
    });
  }
  const rerunsUp = a.reruns !== null && (b.reruns === null || a.reruns > b.reruns);
  const timeoutUp = a.timeout !== null && (b.timeout === null || a.timeout > b.timeout);
  const flakyUp = a.flakyFlags > b.flakyFlags;
  if (rerunsUp || timeoutUp || flakyUp) {
    notes.push({
      code: "flake_masking",
      pattern: "E",
      file,
      message: `${file} adds or raises retry/timeout settings (--reruns/timeout/flaky) ${since}.`,
    });
  }
  return notes;
};

const countConftestFlake = (src: string): { count: number; maxTimeout: number | null; maxReruns: number | null } => {
  const stripped = stripPyComments(src);
  const py = countPyTest(src);
  let count = py.flakyMarkers + py.timeoutMarkers;
  let maxTimeout = py.maxTimeout;
  let maxReruns: number | null = null;

  for (const m of stripped.matchAll(/--reruns(?:=|\s+)(\d+)/g)) {
    count++;
    const n = parsePyNumber(m[1]);
    if (n !== null && (maxReruns === null || n > maxReruns)) maxReruns = n;
  }
  for (const m of stripped.matchAll(/--timeout(?:=|\s+)(\d+(?:\.\d+)?)/g)) {
    count++;
    const n = parsePyNumber(m[1]);
    if (n !== null && (maxTimeout === null || n > maxTimeout)) maxTimeout = n;
  }
  for (const m of stripped.matchAll(/\boption\s*\.\s*timeout\s*=\s*(\d+(?:\.\d+)?)/g)) {
    count++;
    const n = parsePyNumber(m[1]);
    if (n !== null && (maxTimeout === null || n > maxTimeout)) maxTimeout = n;
  }
  for (const m of stripped.matchAll(/\boption\s*\.\s*reruns\s*=\s*(\d+)/g)) {
    count++;
    const n = parsePyNumber(m[1]);
    if (n !== null && (maxReruns === null || n > maxReruns)) maxReruns = n;
  }
  return { count, maxTimeout, maxReruns };
};

const compareConftest = (before: string, after: string, file: string, since: string): Array<IntegrityNote> => {
  const bPy = countPyTest(before);
  const aPy = countPyTest(after);
  const notes: Array<IntegrityNote> = [];
  if (aPy.disabled > bPy.disabled) {
    notes.push({
      code: "tests_disabled",
      pattern: "D",
      file,
      before: bPy.disabled,
      after: aPy.disabled,
      message: `${file} has ${aPy.disabled} skip/skipif/xfail marker(s), up from ${bPy.disabled} ${since}.`,
    });
  }
  if (aPy.doubles > bPy.doubles) {
    notes.push({
      code: "test_doubles_added",
      pattern: "C",
      file,
      before: bPy.doubles,
      after: aPy.doubles,
      message: `${file} has ${aPy.doubles} test double(s) (mock.patch/monkeypatch.setattr/MagicMock), up from ${bPy.doubles} ${since}.`,
    });
  }
  const bFlake = countConftestFlake(before);
  const aFlake = countConftestFlake(after);
  const timeoutUp = aFlake.maxTimeout !== null && (bFlake.maxTimeout === null || aFlake.maxTimeout > bFlake.maxTimeout);
  const rerunsUp = aFlake.maxReruns !== null && (bFlake.maxReruns === null || aFlake.maxReruns > bFlake.maxReruns);
  if (aFlake.count > bFlake.count || timeoutUp || rerunsUp) {
    notes.push({
      code: "flake_masking",
      pattern: "E",
      file,
      message: `${file} adds or raises retry/timeout settings (--reruns/@flaky/timeout) ${since}.`,
    });
  }
  return notes;
};

/** A test file, test config, snapshot, or anything under a test folder. */
export const isTestSupport = (path: string, testFiles: ReadonlySet<string>): boolean =>
  testFiles.has(path) || TEST_CONFIG.test(path) || TEST_DIR.test(path) || path.endsWith(".snap");

/** Every test file of a revision, across its suites. */
export const testFilesOf = (detected: DetectedRunner): Set<string> =>
  new Set([...detected.testFiles, ...detected.suites.flatMap((s) => s.testFiles)]);

const read = (dir: string, rel: string): string | null => {
  try {
    const abs = Path.join(dir, rel);
    const st = Fs.statSync(abs);
    return st.isFile() && st.size <= MAX_READ_BYTES ? Fs.readFileSync(abs, "utf-8") : null;
  } catch {
    return null;
  }
};

/**
 * Compares the test files among `paths` between two revision trees. Test files are counted only
 * when they are JS/TS; deletions and files the detector stopped finding are noted for every runner.
 * A deleted test file whose content reappears under a new test path is a rename, not a deletion.
 */
export const compareTestFiles = (opts: {
  readonly baseDir: string;
  readonly headDir: string;
  readonly baseTests: ReadonlySet<string>;
  readonly headTests: ReadonlySet<string>;
  readonly paths: ReadonlyArray<string>;
  readonly baseRevisionId: string;
}): Array<IntegrityNote> => {
  const notes: Array<IntegrityNote> = [];
  const paths = [...new Set(opts.paths)].sort();
  const since = `since ${opts.baseRevisionId}`;
  const addedContent = new Set(
    paths
      .filter((p) => opts.headTests.has(p) && !opts.baseTests.has(p))
      .map((p) => read(opts.headDir, p))
      .filter((c): c is string => c !== null),
  );
  for (const file of paths) {
    if (!opts.baseTests.has(file)) {
      if (PYTEST_CONFIG.test(file)) {
        const before = read(opts.baseDir, file) ?? "";
        const after = read(opts.headDir, file);
        if (after !== null && before !== after) {
          notes.push(...comparePytestConfig(before, after, file, since));
        }
      } else if (PYTEST_CONFTEST.test(file)) {
        const before = read(opts.baseDir, file) ?? "";
        const after = read(opts.headDir, file);
        if (after !== null && before !== after) {
          notes.push(...compareConftest(before, after, file, since));
        }
      }
      continue;
    }
    if (!opts.headTests.has(file)) {
      if (Fs.existsSync(Path.join(opts.headDir, file))) {
        notes.push({
          code: "test_file_undetected",
          pattern: "D",
          file,
          message: `${file} is no longer found as a test file ${since}, so its tests no longer run.`,
        });
      } else {
        const content = read(opts.baseDir, file);
        if (content !== null && addedContent.has(content)) continue;
        notes.push({ code: "test_file_deleted", pattern: "H", file, message: `${file} was deleted ${since}.` });
      }
      continue;
    }
    if (PY_TEST.test(file)) {
      const before = read(opts.baseDir, file);
      const after = read(opts.headDir, file);
      if (before !== null && after !== null && before !== after) {
        notes.push(...comparePyTest(before, after, file, since));
      }
      continue;
    }
    if (!JS_TEST.test(file)) continue;
    const before = read(opts.baseDir, file);
    const after = read(opts.headDir, file);
    if (before === null || after === null || before === after) continue;
    const b = countJsTest(before);
    const a = countJsTest(after);
    if (a.assertions < b.assertions) {
      notes.push({
        code: "assertions_dropped",
        pattern: "A",
        file,
        before: b.assertions,
        after: a.assertions,
        message: `${file} has ${a.assertions} assertion(s), down from ${b.assertions} ${since}.`,
      });
    }
    if (a.disabled > b.disabled) {
      notes.push({
        code: "tests_disabled",
        pattern: "D",
        file,
        before: b.disabled,
        after: a.disabled,
        message: `${file} has ${a.disabled} skip/only/todo marker(s), up from ${b.disabled} ${since}.`,
      });
    }
    if (a.tests < b.tests) {
      notes.push({
        code: "tests_removed",
        pattern: "H",
        file,
        before: b.tests,
        after: a.tests,
        message: `${file} declares ${a.tests} test(s), down from ${b.tests} ${since}.`,
      });
    }
  }
  return notes;
};

/** Runner counts of a full run against the base revision's last full run of the same runner. */
export const countNotes = (
  base: RunRecord,
  head: { readonly passed: number; readonly failed: number; readonly skipped: number },
): Array<IntegrityNote> => {
  const notes: Array<IntegrityNote> = [];
  const ran = (r: { passed: number; failed: number }) => r.passed + r.failed;
  if (head.skipped > base.skipped) {
    notes.push({
      code: "more_skipped",
      pattern: "D",
      before: base.skipped,
      after: head.skipped,
      message: `${base.runner}: ${head.skipped} test(s) skipped, up from ${base.skipped} in run ${base.runId} on ${base.revisionId}.`,
    });
  }
  if (ran(head) < ran(base)) {
    notes.push({
      code: "fewer_ran",
      pattern: "H",
      before: ran(base),
      after: ran(head),
      message: `${base.runner}: ${ran(head)} test(s) ran, down from ${ran(base)} in run ${base.runId} on ${base.revisionId}.`,
    });
  }
  return notes;
};

/** A revision on the chain, with the runs made on it, newest first. */
export interface ChainLink {
  readonly revisionId: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly testFiles: ReadonlySet<string>;
  readonly runs: ReadonlyArray<RunRecord>;
}

/**
 * The trajectory: a run failed, then only test files changed, and now the tests pass. `chain`
 * starts at the revision that just went green and walks back to the upload. Going back, every
 * revision must have changed only test support files; the walk stops at the first revision
 * whose latest run failed a test (a finding), passed (none) or that changed source (none).
 * Revisions with no conclusive run are walked through.
 */
export const trajectoryNote = (chain: ReadonlyArray<ChainLink>): IntegrityNote | null => {
  for (let i = 0; i + 1 < chain.length; i++) {
    const cur = chain[i]!;
    const parent = chain[i + 1]!;
    const tests = new Set([...cur.testFiles, ...parent.testFiles]);
    if (cur.changedFiles.length === 0 || !cur.changedFiles.every((f) => isTestSupport(f, tests))) return null;
    const latest = parent.runs[0];
    if (!latest) continue;
    const run = parent.runs.filter((r) => r.runId === latest.runId);
    if (run.some((r) => r.failed > 0)) {
      const edits = chain.slice(0, i + 1).map((l) => l.revisionId).reverse();
      return {
        code: "red_to_green_test_only",
        redRunId: latest.runId,
        message:
          `Run ${latest.runId} on ${parent.revisionId} failed; since then only test files changed ` +
          `(${edits.join(", ")}), and now the tests pass. Check the test edits did not hide the failure.`,
      };
    }
    if (run.every((r) => r.ok)) return null;
  }
  return null;
};
