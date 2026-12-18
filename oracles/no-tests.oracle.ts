/**
 * No-tests oracle.
 *
 * LAW: a run is green exactly when at least one test ran and none failed. Skipped tests did
 * not run. The one exception is `affected`: after a fully green run, when nothing the tests use
 * has changed, it is green without running anything.
 *
 * Authority: John (@johnstryder), 2026-12-17: "No tests ran" is a failure, so an agent can't
 * mistake it for a pass; `affected` stays green when an edit touches no test.
 *
 * The real server runs the real tests; the expected answer is a count over the project.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

const FILES = 3;
type Outcome = "pass" | "fail" | "skip";
interface Test {
  group: "one" | "two";
  outcome: Outcome;
}
type Step =
  | { op: "all"; shards: number; group: "one" | "two" | null }
  | { op: "files"; shards: number; files: Array<number> }
  | { op: "affected"; shards: number };
interface History {
  /** The tests in each test file, or null when the file does not exist. */
  files: Array<Array<Test> | null>;
  steps: Array<Step>;
}

const resolve = (h: History): History => ({
  files: h.files,
  steps: h.steps.map((s) =>
    s.op === "files" ? { ...s, files: [...new Set(s.files)].filter((i) => h.files[i] !== null).sort() } : s,
  ),
});

type Answer = { ok: boolean; failed: boolean; explained: boolean };
const model = (h: History): Array<Answer> => {
  let green = false;
  return h.steps.map((s) => {
    const ran = h.files
      .filter((_, i) => s.op !== "files" || s.files.includes(i))
      .flatMap((tests) => tests ?? [])
      .filter((t) => t.outcome !== "skip" && (s.op !== "all" || s.group === null || t.group === s.group));
    const failed = ran.some((t) => t.outcome === "fail");
    if (s.op === "affected" && green) return { ok: true, failed: false, explained: false };
    const ok = ran.length > 0 && !failed;
    if (ok && (s.op === "affected" || (s.op === "all" && s.group === null))) green = true;
    return { ok, failed, explained: ran.length === 0 };
  });
};

const { post, remove } = useServer();
const body = { pass: "expect(1).toBe(1)", fail: "expect(1).toBe(2)", skip: "expect(1).toBe(2)" };

const driver = async (h: History, observe: (checkpoint: string, value: unknown) => void) => {
  const files: Record<string, string> = { "package.json": "{}", "history.txt": JSON.stringify(h) + Math.random() };
  h.files.forEach((tests, i) => {
    if (!tests) return;
    files[`f${i}.test.ts`] =
      `import { expect, test } from "bun:test";\n` +
      tests.map((t, n) => `test${t.outcome === "skip" ? ".skip" : ""}("group ${t.group} ${n}", () => ${body[t.outcome]});`).join("\n");
  });
  const { workspaceId } = await post("/v0/upload_test", { files, runner: "bun" });
  try {
    for (const s of h.steps) {
      const r = await post("/v0/run_test", {
        workspaceId,
        shards: s.shards,
        mode: s.op,
        ...(s.op === "all" && s.group ? { filter: `group ${s.group}` } : {}),
        ...(s.op === "files" ? { files: s.files.map((i) => `f${i}.test.ts`) } : {}),
      });
      observe("run", { ok: r.ok, failed: (r.failed as number) > 0, explained: String(r.message ?? "").startsWith("No tests ran") });
    }
  } finally {
    await remove(workspaceId);
  }
};

const tests = fc.array(
  fc.record({ group: fc.constantFrom("one" as const, "two" as const), outcome: fc.constantFrom<Outcome>("pass", "pass", "pass", "fail", "skip") }),
  { maxLength: 2 },
);
const shards = fc.integer({ min: 1, max: 3 });
const good = (group: "one" | "two" = "one"): Array<Test> => [{ group, outcome: "pass" }];
const everything: Step = { op: "all", shards: 2, group: null };

oracleProperty<History, Array<Answer>, History>({
  id: "no-tests-is-not-green",
  law: {
    statement:
      "A run is green exactly when at least one test ran and none failed; affected is also green when everything passed before and nothing changed.",
    authority: "John (@johnstryder), 2026-12-17: no tests ran counts as a failure; affected stays green when an edit touches no test",
    limits:
      "bun test only. Runners that do not print how many tests ran (gradle without test logging, zig build test) cannot be judged and still count as one passed test.",
  },
  histories: {
    arbitrary: fc.record({
      files: fc.array(fc.option(tests, { freq: 4 }), { minLength: FILES, maxLength: FILES }),
      steps: fc.array(
        fc.oneof(
          fc.record({ op: fc.constant("all" as const), shards, group: fc.constantFrom("one" as const, "two" as const, null) }),
          fc.record({ op: fc.constant("files" as const), shards, files: fc.array(fc.nat(FILES - 1), { maxLength: 2 }) }),
          fc.record({ op: fc.constant("affected" as const), shards }),
        ),
        { minLength: 1, maxLength: 4 },
      ),
    }),
    runs: 40,
    fixedSeeds: [1],
    bases: 2,
    states: ["no test ran", "some files have no matching test", "nothing to do after a pass"],
    constructed: [
      { name: "no test files", enters: ["no test ran"], build: () => ({ files: [null, null, null], steps: [everything, { op: "affected", shards: 1 }] }) },
      { name: "test files without tests", enters: ["no test ran"], build: () => ({ files: [[], [], null], steps: [everything] }) },
      { name: "every test skipped", enters: ["no test ran"], build: () => ({ files: [[{ group: "one", outcome: "skip" }], null, null], steps: [everything] }) },
      { name: "empty list of files", enters: ["no test ran"], build: () => ({ files: [good(), null, null], steps: [{ op: "files", shards: 1, files: [] }] }) },
      { name: "name matches nothing", enters: ["no test ran"], build: () => ({ files: [good(), null, null], steps: [{ op: "all", shards: 1, group: "two" }] }) },
      {
        name: "name matches tests in one shard only",
        enters: ["some files have no matching test"],
        build: () => ({ files: [good("one"), good("two"), null], steps: [{ op: "all", shards: 2, group: "two" }] }),
      },
      {
        name: "affected with nothing changed",
        enters: ["nothing to do after a pass"],
        build: () => ({ files: [good(), good(), null], steps: [everything, { op: "affected", shards: 2 }] }),
      },
    ],
  },
  resolve,
  model,
  reached: (h, _trace, expected) => [
    ...(expected.some((a) => a.explained) ? ["no test ran"] : []),
    ...(h.steps.some(
      (s, i) => s.op === "all" && s.group !== null && !expected[i]!.explained && h.files.some((f) => f && !f.some((t) => t.group === s.group)),
    )
      ? ["some files have no matching test"]
      : []),
    ...(expected.some((a, i) => a.ok && h.steps[i]!.op === "affected" && i > 0) ? ["nothing to do after a pass"] : []),
  ],
  driver,
  check: (_h, trace, expected) => differs("run", "green means tested", trace.map((o) => o.value), expected) ?? pass,
  calibrations: [
    {
      name: "green without tests",
      law: "green means tested",
      history: { constructed: "no test files" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ok: true, failed: false, explained: false } })),
    },
  ],
});
