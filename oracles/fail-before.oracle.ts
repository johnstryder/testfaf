/**
 * Fail-before oracle.
 *
 * LAW 1 (analytics only): `ok` is whether the selected tests passed, whatever fail-before
 * found. The overlay it runs on never becomes the workspace's latest revision.
 * LAW 2 (judged by what it did): when a revision adds tests and changes source, each new test
 * that passes gets the verdict its run on the build without the fix earns: an assertion that
 * fails there `fails_correctly`, a test that passes there `passes_on_both`, a crash there
 * `fails_wrong_reason`, and a file that cannot load there `errors_on_before`. A test that
 * fails after the change `fails_after`. A change to tests only is not judged.
 *
 * Authority: docs/explore/fail-before-pass-after.md §2.4 and §6, Q&A of 2026-12-18 with
 * John (@johnstryder): analytics, not a gate; it runs automatically and never sets ok: false.
 *
 * The real server runs the real tests. The expected answer comes from what each kind of test
 * does with the old and the new value of one exported number.
 */
import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

/** What a new test does. The fix changes `v` from 1 to 2 and adds the export `w`. */
const KINDS = ["asserts the fix", "asserts nothing new", "crashes without the fix", "uses a new export", "fails after"] as const;
type Kind = (typeof KINDS)[number];
interface History {
  /** The revision changes `src/v.ts`; otherwise it only adds tests. */
  fixesSource: boolean;
  /** New test files, each holding tests of these kinds. */
  files: Array<Array<Kind>>;
  mode: "all" | "affected";
  shards: number;
}

type Verdicts = Record<string, string>;
interface Answer {
  ok: boolean;
  skipped: string | null;
  verdicts: Verdicts;
  latestIsTheFix: boolean;
}

const body: Record<Kind, string> = {
  "asserts the fix": "expect(v).toBe(2)",
  "asserts nothing new": "expect(1).toBe(1)",
  "crashes without the fix": "{ if (v !== 2) (undefined as any).boom; }",
  "uses a new export": "expect(w()).toBe(1)",
  "fails after": "expect(v).toBe(3)",
};

const model = (h: History): Answer => {
  const v = h.fixesSource ? 2 : 1;
  const passesAfter: Record<Kind, boolean> = {
    "asserts the fix": v === 2,
    "asserts nothing new": true,
    "crashes without the fix": v === 2,
    "uses a new export": h.fixesSource,
    "fails after": false,
  };
  // A file importing `w` does not load where `w` is missing.
  const loadsAfter = (kinds: Array<Kind>) => h.fixesSource || !kinds.includes("uses a new export");
  const ok = h.files.every((kinds) => loadsAfter(kinds) && kinds.every((k) => passesAfter[k]));
  if (!h.fixesSource) return { ok, skipped: "no_source_change", verdicts: {}, latestIsTheFix: true };

  const onBefore: Record<Kind, string> = {
    "asserts the fix": "fails_correctly",
    "asserts nothing new": "passes_on_both",
    "crashes without the fix": "fails_wrong_reason",
    "uses a new export": "errors_on_before",
    "fails after": "fails_after",
  };
  const verdicts: Verdicts = {};
  h.files.forEach((kinds, f) => {
    const loadsBefore = !kinds.includes("uses a new export");
    kinds.forEach((k, t) => {
      verdicts[`test/new${f}.test.ts::t${t}`] = !passesAfter[k]
        ? "fails_after"
        : loadsBefore
          ? onBefore[k]
          : "errors_on_before";
    });
  });
  return { ok, skipped: null, verdicts, latestIsTheFix: true };
};

const { post, remove } = useServer();

const driver = async (h: History, observe: (checkpoint: string, value: unknown) => void) => {
  const { workspaceId } = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "history.txt": JSON.stringify(h) + Math.random(),
      "src/v.ts": "export const v: number = 1;\n",
      "test/old.test.ts": `import { expect, test } from "bun:test";\nimport { v } from "../src/v";\ntest("old", () => expect(typeof v).toBe("number"));\n`,
    },
  });
  try {
    if (!(await post("/v0/run_test", { workspaceId })).ok) throw new Error("the upload should be green");
    const files: Record<string, string> = {};
    if (h.fixesSource) files["src/v.ts"] = "export const v: number = 2;\nexport const w = () => 1;\n";
    h.files.forEach((kinds, f) => {
      const names = kinds.includes("uses a new export") ? "v, w" : "v";
      files[`test/new${f}.test.ts`] =
        `import { expect, test } from "bun:test";\nimport { ${names} } from "../src/v";\n` +
        kinds.map((k, t) => `test("t${t}", () => ${body[k]});`).join("\n");
    });
    const fix = await post("/v0/modify_test", { workspaceId, files });
    const r = (await post("/v0/run_test", { workspaceId, mode: h.mode, shards: h.shards })) as any;
    // A run without a revision runs the latest one.
    const latest = (await post("/v0/run_test", { workspaceId, mode: "files", files: [] })) as any;
    observe("run", {
      ok: r.ok,
      skipped: r.failBefore?.skipped ?? null,
      verdicts: Object.fromEntries((r.failBefore?.tests ?? []).map((t: any) => [t.id, t.verdict])),
      latestIsTheFix: latest.revisionId === fix.revisionId,
    } satisfies Answer);
  } finally {
    await remove(workspaceId);
  }
};

const kinds = fc.array(fc.constantFrom(...KINDS), { minLength: 1, maxLength: 3 });
const one = (kind: Kind, fixesSource = true): History => ({ fixesSource, files: [[kind]], mode: "all", shards: 1 });

oracleProperty<History, Answer, History>({
  id: "fail-before-judges-new-tests",
  law: {
    statement:
      "ok is whether the selected tests passed, whatever fail-before found, and the overlay never becomes latest; each new test that passes is judged by what it does on the build without the fix.",
    authority:
      "docs/explore/fail-before-pass-after.md §2.4 and §6 (Q&A with John (@johnstryder), 2026-12-18): analytics, not a gate",
    limits:
      "bun test only, with new test files added in one revision on top of a green upload. Flaky tests, the expect hint, the place of the failing assertion, changed tests in existing files, and vitest, jest and pytest are not covered.",
  },
  histories: {
    arbitrary: fc.record({
      fixesSource: fc.boolean(),
      files: fc.array(kinds, { minLength: 1, maxLength: 2 }),
      mode: fc.constantFrom("all" as const, "affected" as const),
      shards: fc.integer({ min: 1, max: 3 }),
    }),
    runs: 25,
    fixedSeeds: [1],
    bases: 2,
    states: [...KINDS, "tests only"],
    constructed: [
      ...KINDS.map((k) => ({ name: k, enters: [k], build: () => one(k) })),
      { name: "tests only", enters: ["tests only"], build: () => one("asserts nothing new", false) },
    ],
  },
  resolve: (h) => h,
  model,
  reached: (h) => [...(h.fixesSource ? KINDS.filter((k) => h.files.some((f) => f.includes(k))) : []), ...(h.fixesSource ? [] : ["tests only"])],
  driver,
  check: (_h, trace: ReadonlyArray<Observation>, expected) => {
    const run = trace.find((o) => o.checkpoint === "run")?.value as Answer | undefined;
    return (
      differs("run", "analytics only", [run?.ok, run?.latestIsTheFix], [expected.ok, expected.latestIsTheFix]) ??
      differs("run", "judged by what it did", [run?.skipped, run?.verdicts], [expected.skipped, expected.verdicts]) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a failing verdict fails the run",
      law: "analytics only",
      history: { constructed: "asserts nothing new" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ...(o.value as Answer), ok: false } })),
    },
    {
      name: "every new test called a good one",
      law: "judged by what it did",
      history: { constructed: "asserts nothing new" },
      corrupt: (trace) =>
        trace.map((o) => {
          const a = o.value as Answer;
          return { ...o, value: { ...a, verdicts: Object.fromEntries(Object.keys(a.verdicts).map((id) => [id, "fails_correctly"])) } };
        }),
    },
  ],
});
