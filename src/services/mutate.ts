/**
 * Diff-scoped mutant generation for JS/TS, with no dependencies beyond Bun.
 *
 * A small tokenizer finds operators, literals, call statements and returns on the changed lines.
 * Bun's transpiler then vets every candidate: a mutant that does not parse is dropped, and so is
 * one whose emitted JS equals the original's (a change inside a type annotation), since no test
 * could kill it.
 */
import type { MutationOperator } from "../schema.ts";

export const MUTABLE_EXTENSIONS: Record<string, "ts" | "tsx" | "js" | "jsx"> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

/** The loader for a mutable source file, or null when the file is not JS/TS source. */
export const loaderFor = (path: string): "ts" | "tsx" | "js" | "jsx" | null => {
  if (path.endsWith(".d.ts") || path.split("/").includes("node_modules")) return null;
  const dot = path.lastIndexOf(".");
  return dot < 0 ? null : (MUTABLE_EXTENSIONS[path.slice(dot)] ?? null);
};

// ---------------------------------------------------------------------------------------------
// Changed lines
// ---------------------------------------------------------------------------------------------

/** Past this many LCS cells, the differing middle of a file is treated as changed wholesale. */
const MAX_LCS_CELLS = 4_000_000;

/** 1-based line numbers of `after` that are added or changed relative to `before`. */
export const changedLines = (before: string | null, after: string): Array<number> => {
  const b = after.split("\n");
  if (before === null) return b.map((_, i) => i + 1);
  const a = before.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const changed: Array<number> = [];
  if (m === 0) return changed;
  if (n === 0 || n * m > MAX_LCS_CELLS) {
    for (let j = start; j < endB; j++) changed.push(j + 1);
    return changed;
  }
  // LCS table over the middle, then walk it to mark the lines of `after` not in the LCS.
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[start + i] === b[start + j]
          ? dp[(i + 1) * w + j + 1]! + 1
          : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (j < m) {
    if (i < n && a[start + i] === b[start + j]) {
      i++;
      j++;
    } else if (i < n && dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) {
      i++;
    } else {
      changed.push(start + j + 1);
      j++;
    }
  }
  return changed;
};

/** Runs of consecutive changed lines, each `[startLine, endLine]` inclusive. */
export const toHunks = (lines: ReadonlyArray<number>): Array<[number, number]> => {
  const hunks: Array<[number, number]> = [];
  for (const line of [...lines].sort((x, y) => x - y)) {
    const last = hunks[hunks.length - 1];
    if (last && line === last[1] + 1) last[1] = line;
    else hunks.push([line, line]);
  }
  return hunks;
};

// ---------------------------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------------------------

type TokenKind = "ident" | "number" | "string" | "template" | "regex" | "punct";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  /** First token on its line. */
  readonly lineStart: boolean;
}

const KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "finally", "for", "function", "if",
  "import", "in", "instanceof", "let", "new", "of", "return", "static", "switch", "throw", "try",
  "typeof", "var", "void", "while", "with", "yield", "as", "satisfies", "from", "type",
  "interface", "declare", "module", "namespace", "keyof",
]);
const VALUE_KEYWORDS = new Set(["this", "super", "true", "false", "null", "undefined"]);

/** Longest first, so `>>>=` is not read as `>`. */
const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=",
  "%=", "&=", "|=", "^=", "**", "<<", ">>",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^",
  "!", "~", "?", ":", "=", ".", "@", "#",
];

const isIdentStart = (c: string) => /[A-Za-z_$\u0080-\uffff]/.test(c);
const isIdentPart = (c: string) => /[A-Za-z0-9_$\u0080-\uffff]/.test(c);

/** True when a token can end an expression, so a following `/` divides and `+` is binary. */
const endsExpression = (t: Token | undefined): boolean => {
  if (!t) return false;
  switch (t.kind) {
    case "ident":
      return !KEYWORDS.has(t.text) || VALUE_KEYWORDS.has(t.text);
    case "number":
    case "string":
    case "template":
    case "regex":
      return true;
    case "punct":
      return t.text === ")" || t.text === "]" || t.text === "}" || t.text === "++" || t.text === "--";
  }
};

/**
 * Splits JS/TS source into tokens, skipping whitespace and comments. Template literal text is one
 * `template` token per stretch, and the code inside `${}` is tokenized as code. JSX text is not
 * understood: anything mis-tokenized there is caught by the transpiler check.
 */
export const tokenize = (src: string): Array<Token> => {
  const tokens: Array<Token> = [];
  /** For each open `{`: whether it opened a template substitution. */
  const braces: Array<boolean> = [];
  let i = 0;
  let line = 1;
  let lastLine = 0;

  const push = (kind: TokenKind, start: number, startLine: number) => {
    tokens.push({
      kind,
      text: src.slice(start, i),
      start,
      end: i,
      line: startLine,
      lineStart: startLine !== lastLine,
    });
    lastLine = line;
  };
  const countLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (src[k] === "\n") line++;
  };

  /** Reads template text from `i` (just past a backtick or `}`) to the closing backtick or `${`. */
  const readTemplate = (start: number, startLine: number) => {
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        i++;
        break;
      }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        braces.push(true);
        break;
      }
      i++;
    }
    countLines(start, i);
    push("template", start, startLine);
  };

  while (i < src.length) {
    const c = src[i]!;
    const start = i;
    const startLine = line;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      i = close < 0 ? src.length : close + 2;
      countLines(start, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i++;
      while (i < src.length && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      i++;
      push("string", start, startLine);
      continue;
    }
    if (c === "`") {
      i++;
      readTemplate(start, startLine);
      continue;
    }
    if (isIdentStart(c)) {
      while (i < src.length && isIdentPart(src[i]!)) i++;
      push("ident", start, startLine);
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      while (i < src.length && /[0-9A-Za-z_.]/.test(src[i]!)) {
        // An exponent sign belongs to the number: `1e-3`.
        if ((src[i] === "e" || src[i] === "E") && (src[i + 1] === "-" || src[i + 1] === "+")) i++;
        i++;
      }
      push("number", start, startLine);
      continue;
    }
    if (c === "/" && !endsExpression(tokens[tokens.length - 1])) {
      i++;
      let inClass = false;
      while (i < src.length && src[i] !== "\n") {
        const r = src[i]!;
        if (r === "\\") i++;
        else if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) break;
        i++;
      }
      i++;
      while (i < src.length && isIdentPart(src[i]!)) i++;
      push("regex", start, startLine);
      continue;
    }
    if (c === "}" && braces.length > 0 && braces[braces.length - 1]) {
      braces.pop();
      i++;
      readTemplate(start, startLine);
      continue;
    }
    const punct = PUNCTUATORS.find((p) => src.startsWith(p, i)) ?? c;
    if (punct === "{") braces.push(false);
    if (punct === "}") braces.pop();
    i += punct.length;
    push("punct", start, startLine);
  }
  return tokens;
};

// ---------------------------------------------------------------------------------------------
// Operators
// ---------------------------------------------------------------------------------------------

export interface MutantCandidate {
  readonly operator: MutationOperator;
  readonly line: number;
  /** 1-based column of the replaced text. */
  readonly column: number;
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
}

const RELATIONAL: Record<string, string> = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };
const EQUALITY: Record<string, string> = { "===": "!==", "!==": "===", "==": "!=", "!=": "==" };
const ARITHMETIC: Record<string, string> = {
  "+": "-", "-": "+", "*": "/", "/": "*", "%": "*", "+=": "-=", "-=": "+=", "++": "--", "--": "++",
};
const LOGICAL: Record<string, string> = { "&&": "||", "||": "&&", "??": "&&" };

const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);
/** Tokens that carry an expression on past a line break, so it is not a statement's end. */
const CONTINUES = new Set([
  ".", "?.", "?", ":", "+", "-", "*", "/", "%", "**", "&&", "||", "??", "==", "===", "!=", "!==",
  "<", ">", "<=", ">=", "&", "|", "^", "<<", ">>", ">>>", "instanceof", "in", ",", "=>",
]);

/** Index of the token closing the bracket opened at `open`, or -1. */
const matchClose = (tokens: ReadonlyArray<Token>, open: number): number => {
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind !== "punct" && t.kind !== "template") continue;
    if (OPENERS.has(t.text) || (t.kind === "template" && t.text.endsWith("${"))) depth++;
    else if (CLOSERS.has(t.text) || (t.kind === "template" && t.text.startsWith("}"))) {
      // A template piece like "}...${" closes one substitution and opens the next.
      if (t.kind === "template" && t.text.endsWith("${")) continue;
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
};

/** Index just past a call statement starting at `k` (`await? a.b?.c(...)(...).d(...)`), or -1. */
const callStatementEnd = (tokens: ReadonlyArray<Token>, k: number): number => {
  let p = k;
  if (tokens[p]?.text === "await") p++;
  const first = tokens[p];
  if (!first || first.kind !== "ident" || (KEYWORDS.has(first.text) && first.text !== "this")) return -1;
  if (first.text === "super") return -1;
  p++;
  let calls = 0;
  for (;;) {
    const t = tokens[p];
    if (!t) break;
    if ((t.text === "." || t.text === "?.") && tokens[p + 1]?.kind === "ident") {
      p += 2;
      continue;
    }
    if (t.text === "(" || (t.text === "?." && tokens[p + 1]?.text === "(")) {
      const open = t.text === "(" ? p : p + 1;
      const close = matchClose(tokens, open);
      if (close < 0) return -1;
      p = close + 1;
      calls++;
      continue;
    }
    break;
  }
  if (calls === 0) return -1;
  const next = tokens[p];
  if (!next) return p;
  if (next.text === ";") return p + 1;
  // Without a semicolon the statement must end at the line break, or at the block's end.
  if (next.text === "}" || (next.lineStart && !CONTINUES.has(next.text))) return p;
  return -1;
};

/** Index just past the expression of `return` at `k`, or -1 when it returns nothing. */
const returnExpressionEnd = (tokens: ReadonlyArray<Token>, k: number): number => {
  const first = tokens[k + 1];
  if (!first || first.line !== tokens[k]!.line || first.text === ";" || first.text === "}") return -1;
  let depth = 0;
  for (let p = k + 1; p < tokens.length; p++) {
    const t = tokens[p]!;
    if (p > k + 1 && depth === 0) {
      if (t.text === ";" || t.text === "}" || t.text === ")" || t.text === "]") return p;
      if (t.lineStart && !CONTINUES.has(t.text) && !CONTINUES.has(tokens[p - 1]!.text)) return p;
    }
    if (t.kind === "punct" && OPENERS.has(t.text)) depth++;
    if (t.kind === "template" && t.text.endsWith("${") && !t.text.startsWith("}")) depth++;
    if (t.kind === "template" && t.text.startsWith("}") && !t.text.endsWith("${")) depth--;
    if (t.kind === "punct" && CLOSERS.has(t.text)) {
      if (depth === 0) return p;
      depth--;
    }
  }
  return tokens.length;
};

const IMPORT_LIKE = new Set(["from", "import", "require", "module", "declare"]);

const isDirective = (tokens: ReadonlyArray<Token>, k: number): boolean =>
  tokens[k]!.lineStart && /^["']use [a-z ]+["']$/.test(tokens[k]!.text);

const spaced = (src: string, t: Token): boolean =>
  /\s/.test(src[t.start - 1] ?? "") && /\s/.test(src[t.end] ?? "");

const numberMutation = (text: string): string | null => {
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  if (text === "0") return "1";
  if (text === "1") return "0";
  return String(Number(text) + 1);
};

/**
 * Every syntactically plausible mutant whose replaced text starts on one of `lines`. Call
 * `vetMutants` next: the tokenizer is heuristic and some candidates will not parse.
 */
export const candidateMutants = (
  src: string,
  lines: ReadonlySet<number>,
  operators: ReadonlySet<MutationOperator>,
): Array<MutantCandidate> => {
  const tokens = tokenize(src);
  const out: Array<MutantCandidate> = [];
  const lineStarts = [0];
  for (let k = 0; k < src.length; k++) if (src[k] === "\n") lineStarts.push(k + 1);
  const add = (operator: MutationOperator, start: number, end: number, line: number, replacement: string) =>
    out.push({
      operator,
      line,
      column: start - lineStarts[line - 1]! + 1,
      start,
      end,
      original: src.slice(start, end),
      replacement,
    });

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (!lines.has(t.line)) continue;
    const prev = tokens[k - 1];
    const next = tokens[k + 1];
    const binary = endsExpression(prev);
    /** `{ "k": v }` or `{ 1: v }`, not the middle of `a ? "x" : y`. */
    const isKey = next?.text === ":" && (prev?.text === "{" || prev?.text === ",");

    if (t.kind === "punct") {
      if (operators.has("relational") && RELATIONAL[t.text] && binary && spaced(src, t)) {
        add("relational", t.start, t.end, t.line, RELATIONAL[t.text]!);
      }
      if (operators.has("equality") && EQUALITY[t.text]) {
        add("equality", t.start, t.end, t.line, EQUALITY[t.text]!);
      }
      if (operators.has("arithmetic") && ARITHMETIC[t.text]) {
        const update = t.text === "++" || t.text === "--";
        // `+x` and `-1` are unary; `++`/`--` are fine either side of their operand.
        if (update || binary) add("arithmetic", t.start, t.end, t.line, ARITHMETIC[t.text]!);
      }
      if (operators.has("logical")) {
        if (LOGICAL[t.text]) add("logical", t.start, t.end, t.line, LOGICAL[t.text]!);
        // A prefix `!` (not TS's postfix non-null `x!`) is dropped.
        if (t.text === "!" && !binary) add("logical", t.start, t.end, t.line, "");
      }
      continue;
    }

    if (t.kind === "ident") {
      if (operators.has("literal") && (t.text === "true" || t.text === "false")) {
        add("literal", t.start, t.end, t.line, t.text === "true" ? "false" : "true");
      }
      if (operators.has("statement")) {
        if (t.text === "return") {
          const end = returnExpressionEnd(tokens, k);
          if (end > k + 1) {
            const from = tokens[k + 1]!;
            const to = tokens[end - 1]!;
            if (!(end === k + 2 && from.text === "undefined")) {
              add("statement", from.start, to.end, t.line, "undefined");
            }
          }
        } else if (
          t.lineStart &&
          prev?.text !== "." &&
          (!prev ||
            [";", "{", "}", ")", "else", "do"].includes(prev.text) ||
            (endsExpression(prev) && prev.line < t.line))
        ) {
          const end = callStatementEnd(tokens, k);
          if (end > 0) add("statement", t.start, tokens[end - 1]!.end, t.line, ";");
        }
      }
      continue;
    }

    if (t.kind === "number" && operators.has("literal")) {
      if (prev?.text === "." || isKey) continue;
      const replacement = numberMutation(t.text);
      if (replacement !== null) add("literal", t.start, t.end, t.line, replacement);
      continue;
    }

    if (t.kind === "string" && operators.has("literal")) {
      if (t.text.length <= 2 || isKey || isDirective(tokens, k)) continue;
      if (prev && (IMPORT_LIKE.has(prev.text) || (prev.text === "(" && IMPORT_LIKE.has(tokens[k - 2]?.text ?? "")))) {
        continue;
      }
      add("literal", t.start, t.end, t.line, `${t.text[0]}${t.text[0]}`);
    }
  }
  return out.sort((x, y) => x.start - y.start || x.operator.localeCompare(y.operator));
};

export const applyMutant = (src: string, m: Pick<MutantCandidate, "start" | "end" | "replacement">): string =>
  `${src.slice(0, m.start)}${m.replacement}${src.slice(m.end)}`;

export interface VetResult {
  readonly mutants: Array<MutantCandidate>;
  /** Candidates that did not parse. */
  readonly invalid: number;
  /** Candidates whose emitted JS equals the original's, e.g. a change in a type annotation. */
  readonly equivalent: number;
}

/**
 * Keeps the candidates that parse and change the emitted JS. If the original itself does not
 * parse, nothing can be told apart, so every candidate is dropped as invalid.
 */
export const vetMutants = (
  src: string,
  loader: "ts" | "tsx" | "js" | "jsx",
  candidates: ReadonlyArray<MutantCandidate>,
): VetResult => {
  const transpiler = new Bun.Transpiler({ loader });
  const emit = (code: string): string | null => {
    try {
      return transpiler.transformSync(code);
    } catch {
      return null;
    }
  };
  const base = emit(src);
  if (base === null) return { mutants: [], invalid: candidates.length, equivalent: 0 };
  const mutants: Array<MutantCandidate> = [];
  let invalid = 0;
  let equivalent = 0;
  const seen = new Set<string>();
  for (const c of candidates) {
    const out = emit(applyMutant(src, c));
    if (out === null) invalid++;
    else if (out === base || seen.has(out)) equivalent++;
    else {
      seen.add(out);
      mutants.push(c);
    }
  }
  return { mutants, invalid, equivalent };
};

/** Picks `max` items spread evenly over `items`, keeping their order. */
export const spreadSample = <T>(items: ReadonlyArray<T>, max: number): Array<T> => {
  if (items.length <= max) return [...items];
  const picked: Array<T> = [];
  for (let k = 0; k < max; k++) picked.push(items[Math.floor((k * items.length) / max)]!);
  return picked;
};
