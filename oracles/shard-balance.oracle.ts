/**
 * Shard-balance oracle.
 *
 * LAW 1 (a partition): however a run is split, every selected test file runs in exactly one
 * shard, and no shard is empty.
 * LAW 2 (repeats stay free): learning per-file durations never costs a warm hit. Asking again
 * about the same files with the same shard count runs nothing, when no run of another project
 * state with that shard count came in between, even though the first run taught new durations
 * and a later upload of the same repo reads them.
 * LAW 3 (phases in order): every shard reports `dispatchedAt ≤ endAt ≤ wallTimeMs`; an executed
 * shard also `dispatchedAt ≤ readyAt ≤ workStartAt ≤ endAt`; a cached one its `cachedFromMs`.
 *
 * Authority: docs/explore/shard-balancing.md, "Decisions (2026-12-18)" #1 (history keyed by
 * repoId + runner) and #2 (keep partitions frozen, repack only past a tail-waste threshold, to
 * keep warm-cache hits); John (@johnstryder), 2026-12-17: repeating a passing run executes
 * nothing (cache oracle LAW 2).
 *
 * The real server runs real bun tests that sleep for a known time; the expected answer is the
 * file list and which runs repeat an earlier question.
 */
import { availableParallelism } from "node:os";
import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

const FILES = ["f0.test.ts", "f1.test.ts", "f2.test.ts", "f3.test.ts"];
const SLEEPS = [0, 30, 150] as const;
type Sleeps = Array<(typeof SLEEPS)[number]>;
type Step = { op: "upload"; sleeps: Sleeps } | { op: "run"; workspace: number; shards: number };
interface History {
  first: Sleeps;
  steps: Array<Step>;
}
type Plan = History;

const resolve = (h: History): Plan => {
  let uploads = 1;
  return {
    first: h.first,
    steps: h.steps.map((s) => {
      if (s.op === "upload") uploads++;
      return s.op === "run" ? { ...s, workspace: s.workspace % uploads } : s;
    }),
  };
};

type Expected = Array<{ files: Array<string>; mustBeCached: boolean }>;
const model = (plan: Plan): Expected => {
  const contents = [plan.first.join(",")];
  /** The project state last run with each shard count: the frozen split of that count is its split. */
  const lastAt = new Map<number, string>();
  const out: Expected = [];
  for (const s of plan.steps) {
    if (s.op === "upload") {
      contents.push(s.sleeps.join(","));
      continue;
    }
    const count = Math.min(s.shards, availableParallelism(), FILES.length);
    const content = contents[s.workspace]!;
    out.push({ files: [...FILES], mustBeCached: lastAt.get(count) === content });
    lastAt.set(count, content);
  }
  return out;
};

const { post, remove } = useServer();

const sleeper = (ms: number) =>
  `import { expect, test } from "bun:test";\ntest("sleeps", async () => { await Bun.sleep(${ms}); expect(1).toBe(1); });\n`;

type Run = { files: Array<string>; empty: number; executed: number; phases: Array<string> };

const phaseProblems = (r: Record<string, any>): Array<string> => {
  const problems: Array<string> = [];
  for (const s of r.shards as Array<Record<string, any>>) {
    const at = `shard ${s.shardIndex}`;
    if (!(s.dispatchedAt >= 0 && s.endAt >= s.dispatchedAt && s.endAt <= (r.wallTimeMs as number))) {
      problems.push(`${at}: dispatchedAt/endAt out of order`);
    }
    if (s.cached) {
      if (typeof s.cachedFromMs !== "number") problems.push(`${at}: cached without cachedFromMs`);
    } else if (!(s.readyAt >= s.dispatchedAt && s.workStartAt >= s.readyAt && s.endAt >= s.workStartAt)) {
      problems.push(`${at}: readyAt/workStartAt out of order`);
    }
  }
  return problems;
};

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  // One repo per history, and files unlike any other history's, so nothing carries over.
  const marker = `${Date.now()}-${Math.random()}`;
  const repo = `oracle/${marker}`;
  const upload = async (sleeps: Sleeps) => {
    const files: Record<string, string> = { "package.json": "{}", "history.txt": marker };
    FILES.forEach((f, i) => (files[f] = sleeper(sleeps[i]!)));
    return (await post("/v0/upload_test", { files, runner: "bun", repo })).workspaceId;
  };
  const workspaces = [await upload(plan.first)];
  try {
    for (const s of plan.steps) {
      if (s.op === "upload") {
        workspaces.push(await upload(s.sleeps));
        continue;
      }
      const r = await post("/v0/run_test", { workspaceId: workspaces[s.workspace], shards: s.shards });
      const shards = r.shards as Array<{ files: Array<string> }>;
      observe("run", {
        files: shards.flatMap((x) => x.files).sort(),
        empty: shards.filter((x) => x.files.length === 0).length,
        executed: r.executedShards as number,
        phases: phaseProblems(r),
      } satisfies Run);
    }
  } finally {
    for (const id of workspaces) await remove(id);
  }
};

const runsOf = (trace: ReadonlyArray<Observation>) =>
  trace.filter((o) => o.checkpoint === "run").map((o) => o.value as Run);

const sleeps = fc.array(fc.constantFrom(...SLEEPS), { minLength: FILES.length, maxLength: FILES.length });
const shards = fc.integer({ min: 1, max: 3 });
const run = (workspace = 0, n = 2): Step => ({ op: "run", workspace, shards: n });
const slowFirst: Sleeps = [150, 0, 0, 30];

oracleProperty<History, Expected, Plan>({
  id: "balanced-shards-stay-cached",
  law: {
    statement:
      "Every run splits its files into non-empty shards that hold each file once; asking again with the same shard count runs nothing, whatever durations were learned; shard phases are in order.",
    authority:
      "docs/explore/shard-balancing.md Decisions (2026-12-18) #1-#2: history per repoId + runner, partitions frozen to keep warm-cache hits; John (@johnstryder), 2026-12-17: repeating a passing run executes nothing",
    limits:
      "bun test only, all tests passing, on one machine. Runs of another project state with the same shard count in between may repack the split, which is allowed. Whether LPT finds a good split is a unit test (test/shard-balance.test.ts), since it depends on timing.",
  },
  histories: {
    arbitrary: fc.record({
      first: sleeps,
      steps: fc.array(
        fc.oneof(
          fc.record({ op: fc.constant("upload" as const), sleeps }),
          { weight: 3, arbitrary: fc.record({ op: fc.constant("run" as const), workspace: fc.nat(2), shards }) },
        ),
        { minLength: 1, maxLength: 6 },
      ),
    }),
    runs: 25,
    fixedSeeds: [1],
    bases: 2,
    states: ["repeat after learning", "re-upload reads durations", "cached shard"],
    constructed: [
      {
        name: "same question after durations were learned",
        enters: ["repeat after learning", "cached shard"],
        build: () => ({ first: slowFirst, steps: [run(0, 2), run(0, 2)] }),
      },
      {
        name: "re-upload of the same repo, then back to the first",
        enters: ["re-upload reads durations", "repeat after learning", "cached shard"],
        build: () => ({ first: slowFirst, steps: [run(0, 2), { op: "upload", sleeps: [0, 150, 30, 0] }, run(1, 3), run(0, 2)] }),
      },
    ],
  },
  resolve,
  model,
  reached: (plan, _trace, expected) => {
    const runs = plan.steps.filter((s): s is Extract<Step, { op: "run" }> => s.op === "run");
    return [
      ...(expected.some((r) => r.mustBeCached) ? ["repeat after learning", "cached shard"] : []),
      ...(runs.some((r, i) => r.workspace > 0 && i > 0) ? ["re-upload reads durations"] : []),
    ];
  },
  driver,
  check: (_plan, trace, expected) => {
    const runs = runsOf(trace);
    return (
      differs(
        "run",
        "a partition",
        runs.map((r) => [r.files, r.empty]),
        expected.map((r) => [r.files, 0]),
      ) ??
      differs(
        "run",
        "repeats stay free",
        runs.map((r, i) => (expected[i]?.mustBeCached ? r.executed : null)),
        expected.map((r) => (r.mustBeCached ? 0 : null)),
      ) ??
      differs(
        "run",
        "phases in order",
        runs.map((r) => r.phases),
        expected.map(() => []),
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a file dropped from the split",
      law: "a partition",
      history: { constructed: "same question after durations were learned" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "run" ? { ...o, value: { ...(o.value as Run), files: (o.value as Run).files.slice(1) } } : o)),
    },
    {
      name: "repacked after learning",
      law: "repeats stay free",
      history: { constructed: "same question after durations were learned" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "run" ? { ...o, value: { ...(o.value as Run), executed: 2 } } : o)),
    },
    {
      name: "work before the isolation was up",
      law: "phases in order",
      history: { constructed: "same question after durations were learned" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "run" ? { ...o, value: { ...(o.value as Run), phases: ["shard 0: readyAt/workStartAt out of order"] } } : o,
        ),
    },
  ],
});
