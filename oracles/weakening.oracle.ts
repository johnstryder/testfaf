/**
 * Test-weakening oracle.
 *
 * LAW 1 (advisory): integrity findings never change `ok`. A run is green exactly when the test
 * ran and passed, whatever was noted.
 * LAW 2 (trajectory): a green `all` run reports `red_to_green_test_only` exactly when, going back
 * from it, every edit was to the test file and the last run before those edits failed a test.
 * Runs on the run's own revision do not count; a run that passed, or a source edit, ends the look-back.
 * LAW 3 (disabled): `modify_test` reports `tests_disabled` exactly when the edit skips a test
 * that was not skipped.
 *
 * Authority: docs/explore/test-weakening.md §7, decided 2026-12-18 (Decision 2: findings are
 * advisory by default; Decision 3: findings go on the existing responses), and the trajectory
 * ("red → test-only edit → green") named there as the strongest signal.
 *
 * The real server runs the real tests. The expected answer is arithmetic over the history: the
 * source returns a number, the test expects a number, and a skipped test does not run.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

type Step =
  | { op: "src"; value: number }
  | { op: "test"; expect: number; skip: boolean }
  | { op: "run"; mode: "all" | "affected" };
interface History {
  steps: Array<Step>;
}

type Answer =
  | { at: "run"; ok: boolean; trajectory: boolean }
  | { at: "edit"; disabled: boolean };

const model = (h: History): Array<Answer> => {
  let value = 1;
  let test = { expect: 1, skip: false };
  // Everything that happened, for the look-back. A run records whether a test failed.
  const events: Array<{ kind: "src" | "test" } | { kind: "run"; ok: boolean; failed: boolean }> = [];
  const out: Array<Answer> = [];
  for (const s of h.steps) {
    if (s.op === "src") {
      value = s.value;
      events.push({ kind: "src" });
    } else if (s.op === "test") {
      out.push({ at: "edit", disabled: s.skip && !test.skip });
      test = { expect: s.expect, skip: s.skip };
      events.push({ kind: "test" });
    } else {
      const failed = !test.skip && value !== test.expect;
      const ok = !test.skip && value === test.expect;
      let trajectory = false;
      if (ok && s.mode === "all") {
        const skipRuns = (i: number) => {
          while (i >= 0 && events[i]!.kind === "run") i--;
          return i;
        };
        // Runs on this same revision do not count; then walk back over test edits only.
        for (let i = skipRuns(events.length - 1); i >= 0 && events[i]!.kind === "test"; i = skipRuns(i - 1)) {
          // The event just before a test edit, when it is a run, is the latest run on its parent.
          const before = events[i - 1];
          if (before?.kind !== "run") continue;
          if (before.failed) trajectory = true;
          if (before.failed || before.ok) break;
        }
      }
      events.push({ kind: "run", ok, failed });
      out.push({ at: "run", ok, trajectory: s.mode === "all" && trajectory });
    }
  }
  return out;
};

const { post, remove } = useServer();
const source = (v: number) => `export const v = () => ${v};\n`;
const testFile = (expect: number, skip: boolean) =>
  `import { expect, test } from "bun:test";\nimport { v } from "./src/v.ts";\ntest${skip ? ".skip" : ""}("v", () => expect(v()).toBe(${expect}));\n`;

const driver = async (h: History, observe: (checkpoint: string, value: unknown) => void) => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "history.txt": JSON.stringify(h) + Math.random(),
      "src/v.ts": source(1),
      "v.test.ts": testFile(1, false),
    },
  });
  try {
    for (const s of h.steps) {
      if (s.op === "src") {
        await post("/v0/modify_test", { workspaceId, files: { "src/v.ts": source(s.value) } });
      } else if (s.op === "test") {
        const r = await post("/v0/modify_test", { workspaceId, files: { "v.test.ts": testFile(s.expect, s.skip) } });
        const notes = ((r.integrity as { notes?: Array<{ code: string }> } | undefined)?.notes ?? []).map((n) => n.code);
        observe("edit", { at: "edit", disabled: notes.includes("tests_disabled") });
      } else {
        const r = await post("/v0/run_test", { workspaceId, mode: s.mode, noCache: true });
        const notes = ((r.integrity as { notes?: Array<{ code: string }> } | undefined)?.notes ?? []).map((n) => n.code);
        observe("run", { at: "run", ok: r.ok, trajectory: notes.includes("red_to_green_test_only") });
      }
    }
  } finally {
    await remove(workspaceId);
  }
};

const digit = fc.constantFrom(0, 1);
const run = (mode: "all" | "affected" = "all"): Step => ({ op: "run", mode });
const weakenAfterRed: Array<Step> = [{ op: "src", value: 0 }, run(), { op: "test", expect: 0, skip: false }, run()];
const fixAfterRed: Array<Step> = [{ op: "src", value: 0 }, run(), { op: "src", value: 1 }, run()];

oracleProperty<History, Array<Answer>, History>({
  id: "weakening-is-advisory-and-trajectory-is-reported",
  law: {
    statement:
      "Findings never change ok; a green all run reports red-to-green-by-test-edit exactly when the test edits since the last source edit followed a failing run; modify_test reports a newly skipped test.",
    authority: "docs/explore/test-weakening.md §7 Decisions 2 and 3, 2026-12-18: findings are advisory and ride on the existing responses",
    limits:
      "bun test only, one test file. The trajectory is per run, not per test: a run counts as red when any test failed. Static checks cover JS/TS only.",
  },
  histories: {
    arbitrary: fc.record({
      // Weighted toward broken source and runs, so test edits often follow a red run.
      steps: fc.array(
        fc.oneof(
          { arbitrary: fc.record({ op: fc.constant("src" as const), value: fc.constantFrom(0, 0, 1) }), weight: 2 },
          { arbitrary: fc.record({ op: fc.constant("test" as const), expect: digit, skip: fc.boolean() }), weight: 3 },
          {
            arbitrary: fc.record({ op: fc.constant("run" as const), mode: fc.constantFrom("all" as const, "all" as const, "affected" as const) }),
            weight: 4,
          },
        ),
        { minLength: 1, maxLength: 8 },
      ),
    }),
    runs: 30,
    fixedSeeds: [1],
    bases: 2,
    states: ["red to green by a test edit", "red to green by a source fix", "test skipped"],
    constructed: [
      { name: "weaken after red", enters: ["red to green by a test edit"], build: () => ({ steps: weakenAfterRed }) },
      { name: "fix after red", enters: ["red to green by a source fix"], build: () => ({ steps: fixAfterRed }) },
      {
        name: "skip, then unskip and rewrite",
        enters: ["test skipped", "red to green by a test edit"],
        build: () => ({
          steps: [
            { op: "src", value: 0 },
            run("affected"),
            { op: "test", expect: 1, skip: true },
            run(),
            { op: "test", expect: 0, skip: false },
            run(),
          ],
        }),
      },
    ],
  },
  resolve: (h) => h,
  model,
  reached: (h, _trace, expected) => [
    ...(expected.some((a) => a.at === "run" && a.trajectory) ? ["red to green by a test edit"] : []),
    ...(expected.some(
      (a, i) => a.at === "run" && a.ok && !a.trajectory && expected.slice(0, i).some((b) => b.at === "run" && !b.ok),
    ) && h.steps.some((s) => s.op === "src")
      ? ["red to green by a source fix"]
      : []),
    ...(expected.some((a) => a.at === "edit" && a.disabled) ? ["test skipped"] : []),
  ],
  driver,
  check: (_h, trace, expected) =>
    differs("run", "findings are advisory and the trajectory is reported", trace.map((o) => o.value), expected) ?? pass,
  calibrations: [
    {
      name: "trajectory missed",
      law: "findings are advisory and the trajectory is reported",
      history: { constructed: "weaken after red" },
      corrupt: (trace) =>
        trace.map((o) => ({ ...o, value: { ...(o.value as object), ...((o.value as Answer).at === "run" ? { trajectory: false } : {}) } })),
    },
  ],
});
