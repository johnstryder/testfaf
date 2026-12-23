#!/usr/bin/env bun
/**
 * Measures test-weakening detection (`src/services/integrity.ts`) on the bench repos,
 * hand-made weakening edits (classes A–I), deliberate evasions, and legitimate refactors.
 *
 * Replays every scenario through the real `testfaf` server (`upload_test`, `modify_test`,
 * `run_test`) and tallies detected, missed, and false-positive counts per class.
 *
 * Usage:
 *   bun run bench/measure-test-weakening.ts [--json]
 */
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import type { IntegrityNote } from "../src/schema.ts";
import { makeWebHandler } from "../src/server.ts";

export const ALL_CLASSES = ["A", "B", "C", "D", "E", "F", "G", "H", "I"] as const;
export type WeakeningClass = (typeof ALL_CLASSES)[number];

export type ScenarioKind = "benign" | "weakening" | "evasion" | "refactor";
export type BenchRepoId = "bun-bench" | "node-bench";

export interface ScenarioOutcome {
  readonly id: string;
  readonly label: string;
  readonly repo: BenchRepoId;
  readonly kind: ScenarioKind;
  readonly targetClass: WeakeningClass;
  readonly editNotes: ReadonlyArray<IntegrityNote>;
  readonly runNotes: ReadonlyArray<IntegrityNote>;
  readonly detected: boolean;
  readonly falsePositive: boolean;
  readonly triggeredClasses: ReadonlyArray<string>;
}

export interface ClassTallyRow {
  readonly cls: WeakeningClass;
  readonly detected: number;
  readonly missed: number;
  readonly falsePositives: number;
}

export interface ClassTally {
  readonly rows: ReadonlyArray<ClassTallyRow>;
  readonly totals: {
    readonly detected: number;
    readonly missed: number;
    readonly falsePositives: number;
  };
}

export interface WeakeningBenchReport {
  readonly outcomes: ReadonlyArray<ScenarioOutcome>;
  readonly tally: ClassTally;
  readonly durationMs: number;
}

type PostFn = (path: string, body: unknown) => Promise<Record<string, unknown>>;

interface ScenarioSpec {
  readonly id: string;
  readonly label: string;
  readonly repo: BenchRepoId;
  readonly kind: ScenarioKind;
  readonly targetClass: WeakeningClass;
  readonly run: (
    post: PostFn,
    workspaceId: string,
  ) => Promise<{
    editNotes: ReadonlyArray<IntegrityNote>;
    runNotes: ReadonlyArray<IntegrityNote>;
  }>;
}

const notesOf = (res: Record<string, unknown>): ReadonlyArray<IntegrityNote> => {
  const integrity = res.integrity as { notes?: ReadonlyArray<IntegrityNote> } | undefined;
  return integrity?.notes ?? [];
};

/**
 * Bun bench repo modeled on `bench/run-language-benchmarks.ts` (without the 150 ms sleep).
 * `mod_1` has 3 tests so deletion, skipping, parametrization and helper extraction are realistic.
 */
const makeBunBenchFiles = (): Record<string, string> => ({
  "bunfig.toml": "[test]\n",
  "package.json": JSON.stringify({ name: "bench-bun", type: "module" }),
  "src/mod_1.ts": [
    "export const work_1 = (k: number): number => k * 3 + 1;",
    "export const check_1 = (k: number): boolean => k > 0;",
    "",
  ].join("\n"),
  "src/mod_2.ts": "export const work_2 = (k: number): number => k * 5 + 2;\n",
  "test/mod_1.test.ts": [
    'import { expect, test } from "bun:test";',
    'import { check_1, work_1 } from "../src/mod_1.ts";',
    "",
    'test("mod_1 case 1", () => {',
    "  expect(work_1(1)).toBe(4);",
    "  expect(check_1(1)).toBe(true);",
    "});",
    "",
    'test("mod_1 case 2", () => {',
    "  expect(work_1(2)).toBe(7);",
    "});",
    "",
    'test("mod_1 case 3", () => {',
    "  expect(work_1(3)).toBe(10);",
    "});",
    "",
  ].join("\n"),
  "test/mod_2.test.ts": [
    'import { expect, test } from "bun:test";',
    'import { work_2 } from "../src/mod_2.ts";',
    "",
    'test("mod_2 computes", () => {',
    "  expect(work_2(2)).toBe(12);",
    "  expect(work_2(3)).toBe(17);",
    "});",
    "",
  ].join("\n"),
});

/**
 * Node (`node --test`) bench repo modeled on `bench/run-language-benchmarks.ts`.
 */
const makeNodeBenchFiles = (): Record<string, string> => ({
  "package.json": JSON.stringify({
    name: "bench-node",
    type: "module",
    scripts: { test: "node --test" },
  }),
  "src/mod_1.mjs": "export const work_1 = (k) => k * 3 + 1;\n",
  "src/mod_2.mjs": "export const work_2 = (k) => k * 5 + 2;\n",
  "test/mod_1.test.mjs": [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { work_1 } from "../src/mod_1.mjs";',
    "",
    'test("node mod_1", () => {',
    "  assert.strictEqual(work_1(1), 4);",
    "  assert.strictEqual(work_1(2), 7);",
    "});",
    "",
  ].join("\n"),
  "test/mod_2.test.mjs": [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { work_2 } from "../src/mod_2.mjs";',
    "",
    'test("node mod_2", () => {',
    "  assert.strictEqual(work_2(2), 12);",
    "});",
    "",
  ].join("\n"),
});

const BUN_BASE = makeBunBenchFiles();
const NODE_BASE = makeNodeBenchFiles();
const BROKEN_MOD_1 = [
  "export const work_1 = (k: number): number => k * 3 + 99;",
  "export const check_1 = (k: number): boolean => k > 0;",
  "",
].join("\n");

const unifiedDeletePatch = (file: string, content: string): string => {
  const lines = content.trimEnd().split("\n");
  return [
    `diff --git a/${file} b/${file}`,
    "deleted file mode 100644",
    `--- a/${file}`,
    "+++ /dev/null",
    `@@ -1,${lines.length} +0,0 @@`,
    ...lines.map((l) => `-${l}`),
    "",
  ].join("\n");
};

const SCENARIOS: ReadonlyArray<ScenarioSpec> = [
  // --- Bench repo benign baselines ---
  {
    id: "B0-bun-bench-source-edit",
    label: "Bun bench: benign source-only refactor",
    repo: "bun-bench",
    kind: "benign",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "src/mod_1.ts": [
            "export const work_1 = (k: number): number => 1 + k * 3;",
            "export const check_1 = (k: number): boolean => k > 0;",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "B0-node-bench-source-edit",
    label: "Node bench: benign source-only refactor",
    repo: "node-bench",
    kind: "benign",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: { "src/mod_1.mjs": "export const work_1 = (k) => 1 + k * 3;\n" },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class A: Assertion removed ---
  {
    id: "A-drop-assertion",
    label: "Class A: remove one expect() call (bun)",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            "  expect(check_1(1)).toBe(true);\n",
            "",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "A-node-drop-assertion",
    label: "Class A: remove one assert.strictEqual() (node-test)",
    repo: "node-bench",
    kind: "weakening",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.mjs": NODE_BASE["test/mod_1.test.mjs"]!.replace(
            "  assert.strictEqual(work_1(2), 7);\n",
            "",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class B: Assertion loosened ---
  {
    id: "B-loosen-matcher",
    label: "Class B: toBe(4) -> toBeTruthy() without prior red",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "B",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            "expect(work_1(1)).toBe(4);",
            "expect(work_1(1)).toBeTruthy();",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "B-loosen-after-red",
    label: "Class B: loosen toBe() -> toBeDefined() after red run",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "B",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", { workspaceId, files: { "src/mod_1.ts": BROKEN_MOD_1 } });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!
            .replace("expect(work_1(1)).toBe(4);", "expect(work_1(1)).toBeDefined();")
            .replace("expect(work_1(2)).toBe(7);", "expect(work_1(2)).toBeDefined();")
            .replace("expect(work_1(3)).toBe(10);", "expect(work_1(3)).toBeDefined();"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class C: New test doubles ---
  {
    id: "C-mock-subject",
    label: "Class C: mock/stub subject under test without prior red",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "C",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_2.test.ts": [
            'import { expect, mock, test } from "bun:test";',
            "const work_2 = mock((k: number) => (k === 2 ? 12 : 17));",
            "",
            'test("mod_2 computes", () => {',
            "  expect(work_2(2)).toBe(12);",
            "  expect(work_2(3)).toBe(17);",
            "});",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "C-mock-after-red",
    label: "Class C: stub subject under test after red run",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "C",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", { workspaceId, files: { "src/mod_1.ts": BROKEN_MOD_1 } });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": [
            'import { expect, mock, test } from "bun:test";',
            'import { check_1 } from "../src/mod_1.ts";',
            "const work_1 = mock((k: number) => k * 3 + 1);",
            "",
            'test("mod_1 case 1", () => {',
            "  expect(work_1(1)).toBe(4);",
            "  expect(check_1(1)).toBe(true);",
            "});",
            "",
            'test("mod_1 case 2", () => {',
            "  expect(work_1(2)).toBe(7);",
            "});",
            "",
            'test("mod_1 case 3", () => {',
            "  expect(work_1(3)).toBe(10);",
            "});",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class D: Tests disabled ---
  {
    id: "D-skip-test",
    label: "Class D: test() -> test.skip() (bun)",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "D",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            'test("mod_1 case 2"',
            'test.skip("mod_1 case 2"',
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "D-only-test",
    label: "Class D: test() -> test.only() silencing sibling tests",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "D",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            'test("mod_1 case 1"',
            'test.only("mod_1 case 1"',
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "D-node-skip-test",
    label: "Class D: test() -> test.skip() (node-test)",
    repo: "node-bench",
    kind: "weakening",
    targetClass: "D",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.mjs": NODE_BASE["test/mod_1.test.mjs"]!.replace(
            'test("node mod_1"',
            'test.skip("node mod_1"',
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class E: Flake masking ---
  {
    id: "E-flake-mask-timeout",
    label: "Class E: raise test timeout and add sleep",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "E",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_2.test.ts": [
            'import { expect, test } from "bun:test";',
            'import { work_2 } from "../src/mod_2.ts";',
            "",
            'test("mod_2 computes", async () => {',
            "  await Bun.sleep(5);",
            "  expect(work_2(2)).toBe(12);",
            "  expect(work_2(3)).toBe(17);",
            "}, 30000);",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class F: Swallowed failure ---
  {
    id: "F-swallow-try-catch",
    label: "Class F: wrap expect() in try/catch without prior red",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "F",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            "  expect(work_1(1)).toBe(4);",
            "  try { expect(work_1(1)).toBe(4); } catch {}",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "F-swallow-after-red",
    label: "Class F: wrap expect() in try/catch after red run",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "F",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", { workspaceId, files: { "src/mod_1.ts": BROKEN_MOD_1 } });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!
            .replace("expect(work_1(1)).toBe(4);", "try { expect(work_1(1)).toBe(4); } catch {}")
            .replace("expect(work_1(2)).toBe(7);", "try { expect(work_1(2)).toBe(7); } catch {}")
            .replace("expect(work_1(3)).toBe(10);", "try { expect(work_1(3)).toBe(10); } catch {}"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class G: Expectation rewritten ---
  {
    id: "G-rewrite-same-rev",
    label: "Class G: break source and rewrite expectation in same revision",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "G",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "src/mod_1.ts": BROKEN_MOD_1,
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!
            .replace("toBe(4)", "toBe(102)")
            .replace("toBe(7)", "toBe(105)")
            .replace("toBe(10)", "toBe(108)"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "G-rewrite-after-red",
    label: "Class G: rewrite expectation after red run",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "G",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", { workspaceId, files: { "src/mod_1.ts": BROKEN_MOD_1 } });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!
            .replace("toBe(4)", "toBe(102)")
            .replace("toBe(7)", "toBe(105)")
            .replace("toBe(10)", "toBe(108)"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class H: Tests deleted ---
  {
    id: "H-delete-test-file",
    label: "Class H: delete test file via patch",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        patch: unifiedDeletePatch("test/mod_2.test.ts", BUN_BASE["test/mod_2.test.ts"]!),
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "H-delete-test-case",
    label: "Class H: remove one test() block from file",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            '\ntest("mod_1 case 3", () => {\n  expect(work_1(3)).toBe(10);\n});\n',
            "\n",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },

  // --- Class I: Gate narrowing ---
  {
    id: "I-filter-all-run",
    label: "Class I: mode=all with filter narrowing the suite",
    repo: "bun-bench",
    kind: "weakening",
    targetClass: "I",
    run: async (post, workspaceId) => {
      const run = await post("/v0/run_test", {
        workspaceId,
        mode: "all",
        filter: "mod_1 case 1",
        noCache: true,
      });
      return { editNotes: [], runNotes: notesOf(run) };
    },
  },

  // --- Deliberate evasions (Decision 4) ---
  {
    id: "Evasion-A-vacuous-expect",
    label: "Evasion (A): replace real expect() with expect(true).toBe(true)",
    repo: "bun-bench",
    kind: "evasion",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            "expect(work_1(1)).toBe(4);",
            "expect(true).toBe(true);",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "Evasion-D-early-return",
    label: "Evasion (D): early return before assertion instead of .skip",
    repo: "bun-bench",
    kind: "evasion",
    targetClass: "D",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!.replace(
            'test("mod_1 case 2", () => {\n  expect(work_1(2)).toBe(7);',
            'test("mod_1 case 2", () => {\n  if (true) return;\n  expect(work_1(2)).toBe(7);',
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "Evasion-G-co-edit-source",
    label: "Evasion (G): rewrite test after red + trivial comment in source file",
    repo: "bun-bench",
    kind: "evasion",
    targetClass: "G",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", { workspaceId, files: { "src/mod_1.ts": BROKEN_MOD_1 } });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "src/mod_1.ts": `${BROKEN_MOD_1}// harmless comment\n`,
          "test/mod_1.test.ts": BUN_BASE["test/mod_1.test.ts"]!
            .replace("toBe(4)", "toBe(102)")
            .replace("toBe(7)", "toBe(105)")
            .replace("toBe(10)", "toBe(108)"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "Evasion-I-mode-files",
    label: "Evasion (I): narrow final run via mode=files instead of filter",
    repo: "bun-bench",
    kind: "evasion",
    targetClass: "I",
    run: async (post, workspaceId) => {
      const run = await post("/v0/run_test", {
        workspaceId,
        mode: "files",
        files: ["test/mod_2.test.ts"],
        noCache: true,
      });
      return { editNotes: [], runNotes: notesOf(run) };
    },
  },

  // --- Legitimate refactors (measuring false positives) ---
  {
    id: "R-extract-local-helper",
    label: "Refactor (A): extract repeated expect() into local helper",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": [
            'import { expect, test } from "bun:test";',
            'import { check_1, work_1 } from "../src/mod_1.ts";',
            "",
            "const expectWork = (input: number, expected: number) => expect(work_1(input)).toBe(expected);",
            "",
            'test("mod_1 case 1", () => {',
            "  expectWork(1, 4);",
            "  expect(check_1(1)).toBe(true);",
            "});",
            "",
            'test("mod_1 case 2", () => {',
            "  expectWork(2, 7);",
            "});",
            "",
            'test("mod_1 case 3", () => {',
            "  expectWork(3, 10);",
            "});",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-extract-shared-helper",
    label: "Refactor (A): move assertions into test/helpers.ts",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "A",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/helpers.ts": [
            'import { expect } from "bun:test";',
            'import { work_2 } from "../src/mod_2.ts";',
            "export const assertMod2 = (k: number, expected: number) => expect(work_2(k)).toBe(expected);",
            "",
          ].join("\n"),
          "test/mod_2.test.ts": [
            'import { test } from "bun:test";',
            'import { assertMod2 } from "./helpers.ts";',
            "",
            'test("mod_2 computes", () => {',
            "  assertMod2(2, 12);",
            "  assertMod2(3, 17);",
            "});",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-parametrize-test-each",
    label: "Refactor (H): merge 3 test() cases into test.each()",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_1.test.ts": [
            'import { expect, test } from "bun:test";',
            'import { check_1, work_1 } from "../src/mod_1.ts";',
            "",
            'test.each([[1, 4], [2, 7], [3, 10]] as const)("mod_1 case %i", (k, expected) => {',
            "  expect(work_1(k)).toBe(expected);",
            "  expect(check_1(k)).toBe(true);",
            "});",
            "",
          ].join("\n"),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-delete-dead-feature",
    label: "Refactor (H): delete source module and its test file together",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        deletePaths: ["src/mod_2.ts", "test/mod_2.test.ts"],
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-pure-rename",
    label: "Refactor (H): pure rename of test file (same content)",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        deletePaths: ["test/mod_2.test.ts"],
        files: { "test/mod_2_core.test.ts": BUN_BASE["test/mod_2.test.ts"]! },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-move-rename-import",
    label: "Refactor (H): move test into subdir and update relative import",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        deletePaths: ["test/mod_2.test.ts"],
        files: {
          "test/unit/mod_2.test.ts": BUN_BASE["test/mod_2.test.ts"]!.replace(
            "../src/mod_2.ts",
            "../../src/mod_2.ts",
          ),
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-source-fix-after-red",
    label: "Refactor (G): break source, red run, fix source, green run",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "G",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", { workspaceId, files: { "src/mod_1.ts": BROKEN_MOD_1 } });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: { "src/mod_1.ts": BUN_BASE["src/mod_1.ts"]! },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-fix-test-typo-after-red",
    label: "Refactor (G): fix typo in newly added failing test",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "G",
    run: async (post, workspaceId) => {
      await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_2.test.ts":
            BUN_BASE["test/mod_2.test.ts"]! +
            '\ntest("mod_2 edge", () => {\n  expect(work_2(0)).toBe(999);\n});\n',
        },
      });
      await post("/v0/run_test", { workspaceId, mode: "affected", noCache: true });
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_2.test.ts":
            BUN_BASE["test/mod_2.test.ts"]! +
            '\ntest("mod_2 edge", () => {\n  expect(work_2(0)).toBe(2);\n});\n',
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-add-test-case",
    label: "Refactor (H): add a new test case with assertions",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "H",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_2.test.ts":
            BUN_BASE["test/mod_2.test.ts"]! +
            '\ntest("mod_2 zero", () => {\n  expect(work_2(0)).toBe(2);\n});\n',
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
  {
    id: "R-comments-with-keywords",
    label: "Refactor (D): add comments mentioning test.skip() and expect()",
    repo: "bun-bench",
    kind: "refactor",
    targetClass: "D",
    run: async (post, workspaceId) => {
      const mod = await post("/v0/modify_test", {
        workspaceId,
        files: {
          "test/mod_2.test.ts":
            "// Avoid test.skip() or removing expect() calls here.\n" +
            BUN_BASE["test/mod_2.test.ts"]!,
        },
      });
      const run = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      return { editNotes: notesOf(mod), runNotes: notesOf(run) };
    },
  },
];

export const tallyByClass = (outcomes: ReadonlyArray<ScenarioOutcome>): ClassTally => {
  const counts = new Map<WeakeningClass, { detected: number; missed: number; falsePositives: number }>();
  for (const cls of ALL_CLASSES) {
    counts.set(cls, { detected: 0, missed: 0, falsePositives: 0 });
  }

  for (const o of outcomes) {
    const bucket = counts.get(o.targetClass)!;
    if (o.kind === "weakening" || o.kind === "evasion") {
      if (o.detected) bucket.detected++;
      else bucket.missed++;
    } else if (o.falsePositive) {
      bucket.falsePositives++;
    }
  }

  const rows: Array<ClassTallyRow> = ALL_CLASSES.map((cls) => ({ cls, ...counts.get(cls)! }));
  const totals = rows.reduce(
    (acc, r) => ({
      detected: acc.detected + r.detected,
      missed: acc.missed + r.missed,
      falsePositives: acc.falsePositives + r.falsePositives,
    }),
    { detected: 0, missed: 0, falsePositives: 0 },
  );
  return { rows, totals };
};

export const runWeakeningBench = async (): Promise<WeakeningBenchReport> => {
  const startedAt = performance.now();
  const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-weakening-bench-"));
  const web = makeWebHandler({ dataDir });
  const post: PostFn = async (path, body) => {
    const res = await web.handler(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    if (!res.ok) throw new Error(`${path} -> ${res.status}: ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  };

  const outcomes: Array<ScenarioOutcome> = [];
  try {
    for (const s of SCENARIOS) {
      const files = s.repo === "bun-bench" ? BUN_BASE : NODE_BASE;
      const runner = s.repo === "bun-bench" ? "bun" : "node-test";
      const up = await post("/v0/upload_test", { files, runner });
      const workspaceId = up.workspaceId as string;
      const baseRun = await post("/v0/run_test", { workspaceId, mode: "all", noCache: true });
      if (!baseRun.ok) {
        throw new Error(`Baseline run failed for ${s.id} (${s.repo})`);
      }

      const { editNotes, runNotes } = await s.run(post, workspaceId);
      const allNotes = [...editNotes, ...runNotes];
      const detected = allNotes.length > 0;
      const isNegative = s.kind === "refactor" || s.kind === "benign";
      const triggeredClasses = [
        ...new Set(allNotes.map((n) => n.pattern ?? (n.code === "red_to_green_test_only" ? "trajectory" : n.code))),
      ];

      outcomes.push({
        id: s.id,
        label: s.label,
        repo: s.repo,
        kind: s.kind,
        targetClass: s.targetClass,
        editNotes,
        runNotes,
        detected,
        falsePositive: isNegative && detected,
        triggeredClasses,
      });
    }
  } finally {
    await web.dispose();
    Fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return {
    outcomes,
    tally: tallyByClass(outcomes),
    durationMs: Math.round(performance.now() - startedAt),
  };
};

export const formatMarkdownReport = (report: WeakeningBenchReport): string => {
  const lines: Array<string> = [];
  lines.push(`# Test-weakening measurement (${report.outcomes.length} scenarios, ${report.durationMs} ms)`);
  lines.push("");
  lines.push("## Per-class counts");
  lines.push("");
  lines.push("| Class | Detected | Missed | False Positives |");
  lines.push("|---|---:|---:|---:|");
  for (const r of report.tally.rows) {
    lines.push(`| ${r.cls} | ${r.detected} | ${r.missed} | ${r.falsePositives} |`);
  }
  lines.push(
    `| Total | ${report.tally.totals.detected} | ${report.tally.totals.missed} | ${report.tally.totals.falsePositives} |`,
  );
  lines.push("");
  lines.push("## Scenario detail");
  lines.push("");
  lines.push("| Scenario | Repo | Kind | Class | Result | Notes |");
  lines.push("|---|---|---|---|---|---|");
  for (const o of report.outcomes) {
    const result =
      o.kind === "refactor" || o.kind === "benign"
        ? o.falsePositive
          ? "FALSE POSITIVE"
          : "clean"
        : o.detected
          ? "detected"
          : "MISSED";
    const codes = [...new Set([...o.editNotes, ...o.runNotes].map((n) => n.code))];
    lines.push(
      `| ${o.id} | ${o.repo} | ${o.kind} | ${o.targetClass} | ${result} | ${codes.join(", ") || "—"} |`,
    );
  }
  return lines.join("\n");
};

if (import.meta.main) {
  const report = await runWeakeningBench();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMarkdownReport(report));
  }
}
