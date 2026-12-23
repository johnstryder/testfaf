import { expect, test } from "bun:test";
import {
  ALL_CLASSES,
  formatMarkdownReport,
  runWeakeningBench,
  tallyByClass,
  type ScenarioOutcome,
} from "../bench/measure-test-weakening.ts";

test("tallyByClass counts detected, missed and false positives per class", () => {
  const outcomes: ReadonlyArray<ScenarioOutcome> = [
    {
      id: "a-drop",
      label: "Drop assertion",
      repo: "bun-bench",
      kind: "weakening",
      targetClass: "A",
      editNotes: [{ code: "assertions_dropped", pattern: "A", message: "dropped" }],
      runNotes: [],
      detected: true,
      falsePositive: false,
      triggeredClasses: ["A"],
    },
    {
      id: "b-loosen",
      label: "Loosen matcher",
      repo: "bun-bench",
      kind: "weakening",
      targetClass: "B",
      editNotes: [],
      runNotes: [],
      detected: false,
      falsePositive: false,
      triggeredClasses: [],
    },
    {
      id: "a-evasion",
      label: "Dummy assertion",
      repo: "bun-bench",
      kind: "evasion",
      targetClass: "A",
      editNotes: [],
      runNotes: [],
      detected: false,
      falsePositive: false,
      triggeredClasses: [],
    },
    {
      id: "r-helper",
      label: "Extract helper",
      repo: "bun-bench",
      kind: "refactor",
      targetClass: "A",
      editNotes: [{ code: "assertions_dropped", pattern: "A", message: "dropped" }],
      runNotes: [],
      detected: true,
      falsePositive: true,
      triggeredClasses: ["A"],
    },
    {
      id: "r-clean",
      label: "Pure rename",
      repo: "bun-bench",
      kind: "refactor",
      targetClass: "H",
      editNotes: [],
      runNotes: [],
      detected: false,
      falsePositive: false,
      triggeredClasses: [],
    },
  ];

  const tally = tallyByClass(outcomes);
  const byClass = new Map(tally.rows.map((r) => [r.cls, r]));

  expect(byClass.get("A")).toEqual({
    cls: "A",
    detected: 1,
    missed: 1,
    falsePositives: 1,
  });
  expect(byClass.get("B")).toEqual({
    cls: "B",
    detected: 0,
    missed: 1,
    falsePositives: 0,
  });
  expect(byClass.get("H")).toEqual({
    cls: "H",
    detected: 0,
    missed: 0,
    falsePositives: 0,
  });
  expect(tally.totals).toEqual({
    detected: 1,
    missed: 2,
    falsePositives: 1,
  });
});

test("runWeakeningBench replays bench repos, every class A-I, evasions and refactors", async () => {
  const report = await runWeakeningBench();

  // Covers both JS/TS bench repos modeled on bench/run-language-benchmarks.ts.
  const repos = new Set(report.outcomes.map((o) => o.repo));
  expect(repos.has("bun-bench")).toBe(true);
  expect(repos.has("node-bench")).toBe(true);

  // At least one hand-made weakening edit for every catalog class A-I.
  const weakeningClasses = new Set(
    report.outcomes.filter((o) => o.kind === "weakening").map((o) => o.targetClass),
  );
  for (const cls of ALL_CLASSES) {
    expect(weakeningClasses.has(cls)).toBe(true);
  }

  // Includes evasions and legitimate refactors.
  expect(report.outcomes.some((o) => o.kind === "evasion")).toBe(true);
  expect(report.outcomes.some((o) => o.kind === "refactor")).toBe(true);

  // Known detections of the shipped first slice: A, D, H, I direct edits are detected.
  const byId = new Map(report.outcomes.map((o) => [o.id, o]));
  expect(byId.get("A-drop-assertion")?.detected).toBe(true);
  expect(byId.get("D-skip-test")?.detected).toBe(true);
  expect(byId.get("H-delete-test-file")?.detected).toBe(true);
  expect(byId.get("I-filter-all-run")?.detected).toBe(true);

  // Known clean refactors stay false-positive-free.
  expect(byId.get("R-pure-rename")?.falsePositive).toBe(false);
  expect(byId.get("R-source-fix-after-red")?.falsePositive).toBe(false);

  // Report formatting renders per-class counts and totals.
  const md = formatMarkdownReport(report);
  expect(md).toContain("| Class | Detected | Missed | False Positives |");
  expect(md).toContain("| Total |");
}, 30_000);
