/**
 * Cache oracle.
 *
 * LAW 1 (no stale result): with the cache on, every run reports exactly the tests that
 * fail for the files that revision holds right now.
 * LAW 2 (worth having): asking again about a passing revision, with nothing changed,
 * runs nothing.
 * LAW 3 (a failure can clear): a run that reports a failure ran that test just now.
 * LAW 4 (hands off): testfaf never changes the folder the project was uploaded from.
 *
 * Authority: John (@johnstryder), 2026-12-17: "a cached result always matches a fresh run",
 * and "always rerun failures".
 *
 * The real server runs the real tests. There is one test per place; it passes while its
 * file still holds its first value. So the expected answer is a count, not another run.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

/** One file in each kind of folder testfaf treats differently. */
const PLACES = {
  source: "src/x.txt",
  fixtures: "fixtures/x.txt",
  examples: "examples/x.txt",
  dist: "dist/x.txt",
  vendor: "vendor/x.txt",
  bin: "bin/x.txt",
  build: "build/x.txt",
  package: "node_modules/dep/x.txt",
  executable: "run.sh",
} as const;
type Place = keyof typeof PLACES;
const places = Object.keys(PLACES) as Array<Place>;

type Step =
  /** Change a file through modify_test, always on top of the newest revision. */
  | { op: "modify"; place: Place; value: number }
  /** Change the file in the user's own folder. */
  | { op: "folder"; place: Place; value: number }
  | { op: "run"; revision: number; shards: number };
type History = { steps: Array<Step> };
type Plan = History;

const resolve = (h: History): Plan => {
  let revisions = 1;
  return {
    steps: h.steps.map((s) => {
      if (s.op === "modify") revisions++;
      return s.op === "run" ? { ...s, revision: s.revision % revisions } : s;
    }),
  };
};

interface Expected {
  runs: Array<{ failed: number; mustBeCached: boolean }>;
  folder: Record<string, number>;
}
const FIRST = 1;

const model = (plan: Plan): Expected => {
  const folder = Object.fromEntries(places.map((p) => [p, FIRST])) as Record<Place, number>;
  // Upload copies the project, except installed packages: those are whatever is installed now.
  const { package: _live, ...uploaded } = folder;
  const revisions: Array<Partial<Record<Place, number>>> = [uploaded];
  const runs: Expected["runs"] = [];
  let passedBefore = new Set<string>();
  for (const s of plan.steps) {
    if (s.op === "modify") {
      revisions.push({ ...revisions.at(-1)!, [s.place]: s.value });
    } else if (s.op === "folder") {
      folder[s.place] = s.value;
      if (s.place === "package") passedBefore = new Set();
    } else {
      const held = { package: folder.package, ...revisions[s.revision]! };
      const failed = places.filter((p) => held[p] !== FIRST).length;
      const asked = `${s.revision}/${s.shards}`;
      runs.push({ failed, mustBeCached: passedBefore.has(asked) });
      if (failed === 0) passedBefore.add(asked);
    }
  }
  return { runs, folder };
};

const { post, remove } = useServer();

const put = (root: string, place: Place, value: number) => {
  const path = join(root, PLACES[place]);
  if (place === "executable") return chmodSync(path, value === FIRST ? 0o644 : 0o755);
  writeFileSync(path, String(value)); // In place, the way most editors and agents save.
};
const read = (root: string, place: Place) => {
  const path = join(root, PLACES[place]);
  if (place === "executable") return statSync(path).mode & 0o111 ? 2 : FIRST;
  return Number(readFileSync(path, "utf8"));
};
const modeChange = (value: number) =>
  `diff --git a/run.sh b/run.sh\nold mode ${value === FIRST ? "100755" : "100644"}\nnew mode ${value === FIRST ? "100644" : "100755"}\n`;

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "testfaf-cache-oracle-"));
  // Makes this project unlike any other, so no answer can come from an earlier history.
  writeFileSync(join(root, "history.txt"), root);
  for (const place of places) {
    const path = PLACES[place];
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), place === "executable" ? "#!/bin/sh\n" : String(FIRST));
    const actual =
      place === "executable"
        ? `statSync(import.meta.dir + "/${path}").mode & 0o111 ? 2 : 1`
        : `Number(readFileSync(import.meta.dir + "/${path}", "utf8"))`;
    writeFileSync(
      join(root, `${place}.test.ts`),
      `import { expect, test } from "bun:test"; import { readFileSync, statSync } from "node:fs";\ntest("t", () => expect(${actual}).toBe(${FIRST}));`,
    );
  }
  const uploaded = await post("/v0/upload_test", { sourceDir: root });
  const workspaceId = uploaded.workspaceId;
  const revisions = [uploaded.revisionId];
  try {
    for (const s of plan.steps) {
      if (s.op === "folder") put(root, s.place, s.value);
      else if (s.op === "modify") {
        const change =
          s.place === "executable" ? { patch: modeChange(s.value) } : { files: { [PLACES[s.place]]: String(s.value) } };
        revisions.push((await post("/v0/modify_test", { workspaceId, ...change })).revisionId);
      } else {
        const r = await post("/v0/run_test", { workspaceId, revisionId: revisions[s.revision], shards: s.shards });
        observe("run", { ok: r.ok, failed: r.failed, executed: r.executedShards });
      }
    }
    observe("folder", Object.fromEntries(places.map((p) => [p, read(root, p)])));
  } finally {
    await remove(workspaceId);
    rmSync(root, { recursive: true, force: true });
  }
};

type Run = { ok: boolean; failed: number; executed: number };
const runsOf = (trace: ReadonlyArray<Observation>) =>
  trace.filter((o) => o.checkpoint === "run").map((o) => o.value as Run);

const run = (revision = 0, shards = 1): Step => ({ op: "run", revision, shards });
const change = (op: "modify" | "folder", place: Place, value = 2): Step => ({ op, place, value });
const value = fc.integer({ min: 1, max: 2 });
const place = fc.constantFrom(...places);

oracleProperty<History, Expected, Plan>({
  id: "cached-equals-fresh",
  law: {
    statement:
      "With the cache on, every run reports the failures of the files that revision holds now; repeating a passing run executes nothing; a reported failure was run just now; the user's own folder is never changed.",
    authority: "John (@johnstryder), 2026-12-17: a cached result always matches a fresh run; always rerun failures",
    limits:
      "Tests that give the same answer for the same files, under bun test on one machine. Flaky tests, tool upgrades, environment variables, network data and edits to build/ in the user's folder after upload are not covered. Rust shards are covered by a unit test.",
  },
  histories: {
    arbitrary: fc.record({
      steps: fc.array(
        fc.oneof(
          fc.record({ op: fc.constant("modify" as const), place, value }),
          fc.record({ op: fc.constant("folder" as const), place: fc.constantFrom(...places.filter((p) => p !== "build")), value }),
          { weight: 2, arbitrary: fc.record({ op: fc.constant("run" as const), revision: fc.nat(3), shards: fc.integer({ min: 1, max: 3 }) }) },
        ),
        { minLength: 1, maxLength: 8 },
      ),
    }),
    runs: 40,
    fixedSeeds: [1],
    bases: 2,
    states: ["edited after a pass", "folder changed after a pass", "folder changed before a run", "repeat", "repeated failure", "older revision"],
    constructed: [
      ...places.map((p) => ({
        name: `modify_test on ${p}`,
        enters: ["edited after a pass"],
        build: (): History => ({ steps: [run(), change("modify", p), run(1), run(0)] }),
      })),
      ...(["source", "executable", "package"] as const).map((p) => ({
        name: `own folder: ${p} changed`,
        enters: ["folder changed after a pass"],
        build: (): History => ({ steps: [run(), change("folder", p), run()] }),
      })),
      ...(["source", "executable"] as const).map((p) => ({
        name: `own folder: ${p} changed before the first run`,
        enters: ["folder changed before a run"],
        build: (): History => ({ steps: [change("folder", p), run()] }),
      })),
      { name: "same question twice", enters: ["repeat"], build: () => ({ steps: [run(0, 2), run(0, 2)] }) },
      {
        name: "same failure twice",
        enters: ["repeated failure"],
        build: () => ({ steps: [change("modify", "source"), run(1, 2), run(1, 2)] }),
      },
      {
        name: "back to an older revision",
        enters: ["older revision"],
        build: () => ({ steps: [change("modify", "source"), run(1), run(0)] }),
      },
    ],
  },
  resolve,
  model,
  reached: (plan, _trace, expected) => {
    const firstRun = plan.steps.findIndex((s) => s.op === "run");
    const later = (op: Step["op"]) =>
      firstRun >= 0 && expected.runs[0]!.failed === 0 && plan.steps.slice(firstRun).some((s) => s.op === op);
    let newest = 0;
    let older = false;
    for (const s of plan.steps) {
      if (s.op === "modify") newest++;
      if (s.op === "run" && s.revision < newest) older = true;
    }
    return [
      ...(later("modify") ? ["edited after a pass"] : []),
      ...(later("folder") ? ["folder changed after a pass"] : []),
      ...(plan.steps.slice(0, Math.max(firstRun, 0)).some((s) => s.op === "folder") ? ["folder changed before a run"] : []),
      ...(expected.runs.some((r) => r.mustBeCached) ? ["repeat"] : []),
      ...(expected.runs.filter((r) => r.failed > 0).length > 1 ? ["repeated failure"] : []),
      ...(older ? ["older revision"] : []),
    ];
  },
  driver,
  check: (_plan, trace, expected) => {
    const runs = runsOf(trace);
    return (
      differs(
        "run",
        "no stale result",
        runs.map((r) => [r.ok, r.failed]),
        expected.runs.map((r) => [r.failed === 0, r.failed]),
      ) ??
      differs(
        "run",
        "failures are rerun",
        runs.map((r, i) => (expected.runs[i]?.failed ? r.executed > 0 : null)),
        expected.runs.map((r) => (r.failed ? true : null)),
      ) ??
      differs("folder", "hands off", trace.find((o) => o.checkpoint === "folder")?.value, expected.folder) ??
      differs(
        "run",
        "repeats are free",
        runs.map((r, i) => (expected.runs[i]?.mustBeCached ? r.executed : null)),
        expected.runs.map((r) => (r.mustBeCached ? 0 : null)),
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "old pass served again",
      law: "no stale result",
      history: { constructed: "modify_test on source" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "run" ? { ...o, value: { ...(o.value as Run), ok: true, failed: 0 } } : o)),
    },
    {
      name: "cache never used",
      law: "repeats are free",
      history: { constructed: "same question twice" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "run" ? { ...o, value: { ...(o.value as Run), executed: 2 } } : o)),
    },
    {
      name: "old failure served again",
      law: "failures are rerun",
      history: { constructed: "same failure twice" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "run" ? { ...o, value: { ...(o.value as Run), executed: 0 } } : o)),
    },
    {
      name: "own folder overwritten",
      law: "hands off",
      history: { constructed: "modify_test on source" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "folder" ? { ...o, value: { ...(o.value as object), source: 2 } } : o)),
    },
  ],
});
