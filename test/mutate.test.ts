import { describe, expect, test } from "bun:test";
import {
  applyMutant,
  candidateMutants,
  changedLines,
  loaderFor,
  spreadSample,
  tokenize,
  toHunks,
  vetMutants,
} from "../src/services/mutate.ts";
import type { MutationOperator } from "../src/schema.ts";

const ALL = new Set<MutationOperator>([
  "relational",
  "equality",
  "arithmetic",
  "logical",
  "literal",
  "statement",
]);

/** `original -> replacement` for each vetted mutant of every line of `src`. */
const mutate = (src: string, ops: ReadonlySet<MutationOperator> = ALL, loader: "ts" | "tsx" = "ts") => {
  const lines = new Set(src.split("\n").map((_, i) => i + 1));
  return vetMutants(src, loader, candidateMutants(src, lines, ops));
};
const pairs = (src: string, ops?: ReadonlySet<MutationOperator>, loader?: "ts" | "tsx") =>
  mutate(src, ops, loader).mutants.map((m) => `${m.original} -> ${m.replacement}`);

describe("changedLines", () => {
  test("marks added and changed lines of the new file only", () => {
    expect(changedLines("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual([2, 4]);
  });
  test("a new file is changed throughout; a pure deletion changes nothing", () => {
    expect(changedLines(null, "x\ny")).toEqual([1, 2]);
    expect(changedLines("a\nb\nc", "a\nc")).toEqual([]);
  });
  test("an inserted line in the middle does not mark the lines after it", () => {
    expect(changedLines("1\n2\n3\n4", "1\n2\nnew\n3\n4")).toEqual([3]);
  });
  test("groups consecutive lines into hunks", () => {
    expect(toHunks([7, 2, 3, 4, 9, 10])).toEqual([
      [2, 4],
      [7, 7],
      [9, 10],
    ]);
  });
});

describe("tokenize", () => {
  test("skips comments and keeps strings, templates and regexes whole", () => {
    const kinds = tokenize("a /* x < y */ + 'b // c'; // d < e\n/re+g/.test(`t ${n + 1} u`)").map(
      (t) => `${t.kind}:${t.text}`,
    );
    expect(kinds).toEqual([
      "ident:a",
      "punct:+",
      "string:'b // c'",
      "punct:;",
      "regex:/re+g/",
      "punct:.",
      "ident:test",
      "punct:(",
      "template:`t ${",
      "ident:n",
      "punct:+",
      "number:1",
      "template:} u`",
      "punct:)",
    ]);
  });
  test("tells division from a regex by what comes before", () => {
    expect(tokenize("x = a / b / c").filter((t) => t.kind === "regex")).toEqual([]);
    expect(tokenize("x = /a/g").map((t) => t.kind)).toEqual(["ident", "punct", "regex"]);
  });
});

describe("operators", () => {
  test("relational boundaries, only on spaced binary operators", () => {
    expect(pairs("export const f = (a: number, b: number) => a < b || a >= 10;", new Set(["relational"]))).toEqual([
      "< -> <=",
      ">= -> >",
    ]);
  });
  test("generics and JSX tags are not comparisons", () => {
    expect(pairs("const m: Map<string, Array<number>> = new Map<string, Array<number>>();", new Set(["relational"]))).toEqual([]);
    expect(
      pairs("export const C = (p: { n: number }) => <div className=\"x\">{p.n}</div>;", new Set(["relational"]), "tsx"),
    ).toEqual([]);
  });
  test("equality flips", () => {
    expect(pairs("if (a === b && c != d) go();", new Set(["equality"]))).toEqual(["=== -> !==", "!= -> =="]);
  });
  test("arithmetic is binary only; unary minus and plus are left alone", () => {
    expect(pairs("const x = -a + b * c % d; i++; y -= 2; const z = +s;", new Set(["arithmetic"]))).toEqual([
      "+ -> -",
      "* -> /",
      "% -> *",
      "++ -> --",
      "-= -> +=",
    ]);
  });
  test("logical swaps and a prefix ! is dropped, but TS non-null x! is not", () => {
    expect(pairs("const v = (a && b || c) ?? d; if (!ok) x!.go();", new Set(["logical"]))).toEqual([
      "&& -> ||",
      "|| -> &&",
      "?? -> &&",
      "! -> ",
    ]);
  });
  test("literals: booleans, numbers and strings, but not imports, keys or directives", () => {
    const src = [
      '"use strict";',
      'import { a } from "./a";',
      'const m = { "key": 1, n: 0 };',
      'export const f = () => (ready ? 42 : "ok") && true;',
      'const lazy = import("./lazy");',
    ].join("\n");
    expect(pairs(src, new Set(["literal"]))).toEqual(["1 -> 0", "0 -> 1", "42 -> 43", '"ok" -> ""', "true -> false"]);
  });
  test("literal types are equivalent mutants: they vanish from the emitted JS", () => {
    const r = mutate('type Mode = "a" | "b"; let flag: true = true;', new Set(["literal"]));
    expect(r.mutants.map((m) => `${m.original} -> ${m.replacement}`)).toEqual(["true -> false"]);
    expect(r.equivalent).toBe(3);
  });
  test("statement removal drops call statements and nulls returned values", () => {
    const src = [
      "export async function save(db: Db, x: number) {",
      "  audit.log(x);",
      "  await db.write(x)",
      "  const y = compute(x);",
      "  return y * 2;",
      "}",
    ].join("\n");
    expect(pairs(src, new Set(["statement"]))).toEqual([
      "audit.log(x); -> ;",
      "await db.write(x) -> ;",
      "y * 2 -> undefined",
    ]);
  });
  test("a multi-line call statement is removed whole; a bare return is untouched", () => {
    const src = ["function f() {", "  emit(", "    1,", "    2,", "  );", "  return;", "}"].join("\n");
    const out = mutate(src, new Set(["statement"])).mutants;
    expect(out.map((m) => m.replacement)).toEqual([";"]);
    expect(applyMutant(src, out[0]!)).toBe(["function f() {", "  ;", "  return;", "}"].join("\n"));
  });
  test("only changed lines are mutated", () => {
    const src = "const a = x + 1;\nconst b = y + 2;\n";
    const out = candidateMutants(src, new Set([2]), ALL);
    expect(out.every((m) => m.line === 2)).toBe(true);
    expect(out.length).toBeGreaterThan(0);
  });
  test("mutants that do not parse are dropped", () => {
    // `-` after `typeof x` mis-reads as binary at worst; a broken candidate must never be kept.
    const src = "const t = typeof x === 'string' ? x : `${x}`;";
    const r = mutate(src);
    for (const m of r.mutants) expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(applyMutant(src, m))).not.toThrow();
  });
  test("column is 1-based within the line", () => {
    const [m] = mutate("\n  return a < b;", new Set(["relational"])).mutants;
    expect([m!.line, m!.column]).toEqual([2, 12]);
  });
});

describe("helpers", () => {
  test("loaderFor knows JS/TS sources and ignores declarations and node_modules", () => {
    expect(loaderFor("src/a.ts")).toBe("ts");
    expect(loaderFor("src/a.mjs")).toBe("js");
    expect(loaderFor("src/C.tsx")).toBe("tsx");
    expect(loaderFor("src/a.d.ts")).toBe(null);
    expect(loaderFor("node_modules/x/a.js")).toBe(null);
    expect(loaderFor("src/a.py")).toBe(null);
  });
  test("spreadSample keeps order and spreads over the whole list", () => {
    expect(spreadSample([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3)).toEqual([1, 4, 7]);
    expect(spreadSample([1, 2], 5)).toEqual([1, 2]);
  });
});
