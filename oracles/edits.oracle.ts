/**
 * Edits oracle.
 *
 * LAW (your edit is what runs): a run tests the files of the revision it was asked about,
 * however the project's own packages and folders are linked together. An edit made with
 * modify_test always counts; an edit to the user's own folder after the upload never does.
 *
 * Authority: John (@johnstryder), 2026-12-17: chose "Monorepo edits" ("an edited package is
 * ignored and the old copy is tested, so broken code shows green") as a bug to fix.
 *
 * The real server runs the real tests. The expected answer is arithmetic: each package adds
 * its own number to the package it uses, and each test expects the total it had at the start.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

const PACKAGES = 3;
/** How one package reaches another. The first three are what package managers create. */
const LINKS = ["hoisted", "unscoped", "isolated", "folder link", "absolute link"] as const;
type Link = (typeof LINKS)[number];

type Step =
  | { op: "modify"; base: number; pkg: number; value: number }
  | { op: "folder"; pkg: number; value: number }
  | { op: "run"; revision: number };
interface History {
  /** Package i uses package i - 1 through this link, or nothing. Package 0 uses nothing. */
  uses: Array<Link | null>;
  /** The test of package i reaches it through this link. */
  tests: Array<Link>;
  steps: Array<Step>;
}
type Plan = History;

const resolve = (h: History): Plan => {
  let revisions = 1;
  return {
    uses: h.uses.map((l, i) => (i === 0 ? null : l)),
    tests: h.tests,
    steps: h.steps.map((s) => {
      if (s.op === "modify") return { ...s, base: s.base % revisions++ };
      return s.op === "run" ? { ...s, revision: s.revision % revisions } : s;
    }),
  };
};

const FIRST = 1;
const total = (plan: Plan, own: ReadonlyArray<number>, i: number): number =>
  own[i]! + (plan.uses[i] ? total(plan, own, i - 1) : 0);

const model = (plan: Plan): Array<number> => {
  const first = Array.from({ length: PACKAGES }, () => FIRST);
  const revisions = [first];
  const failed: Array<number> = [];
  for (const s of plan.steps) {
    if (s.op === "modify") revisions.push(revisions[s.base]!.map((v, i) => (i === s.pkg ? s.value : v)));
    if (s.op === "run") {
      const own = revisions[s.revision]!;
      failed.push(first.filter((_, i) => total(plan, own, i) !== total(plan, first, i)).length);
    }
  }
  return failed;
};

const { post, remove } = useServer();

const importOf = (link: Link, to: number, up: string) =>
  ({
    hoisted: `@w/p${to}`,
    unscoped: `p${to}`,
    isolated: `@own/p${to}`,
    "folder link": `${up}/linked/p${to}/i`,
    "absolute link": `${up}/linked-absolute/p${to}/i`,
  })[link];
const packageSource = (plan: Plan, i: number, own: number) => {
  const link = plan.uses[i];
  return `${link ? `import { v as d } from "${importOf(link, i - 1, "../..")}";` : "const d = 0;"}\nexport const v = ${own} + d;\n`;
};

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "testfaf-edits-oracle-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const link = (path: string, to: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(to, join(root, path));
  };
  write("history.txt", root);
  write("package.json", `{"private":true,"workspaces":["packages/*"]}`);
  write("node_modules/other/index.js", "");
  link("linked", "packages");
  link("linked-absolute", join(root, "packages"));
  const first = plan.uses.map(() => FIRST);
  for (let i = 0; i < PACKAGES; i++) {
    write(`packages/p${i}/package.json`, `{"name":"@w/p${i}","main":"i.ts"}`);
    write(`packages/p${i}/i.ts`, packageSource(plan, i, FIRST));
    link(`node_modules/@w/p${i}`, `../../packages/p${i}`);
    link(`node_modules/p${i}`, `../packages/p${i}`);
    if (i > 0) link(`packages/p${i}/node_modules/@own/p${i - 1}`, `../../../p${i - 1}`);
    link(`tests/node_modules/@own/p${i}`, `../../../packages/p${i}`);
    write(
      `tests/p${i}.test.ts`,
      `import { expect, test } from "bun:test";\nimport { v } from "${importOf(plan.tests[i]!, i, "..")}";\ntest("t", () => expect(v).toBe(${total(plan, first, i)}));`,
    );
  }
  const uploaded = await post("/v0/upload_test", { sourceDir: root });
  const workspaceId = uploaded.workspaceId;
  const revisions = [uploaded.revisionId];
  try {
    for (const s of plan.steps) {
      if (s.op === "folder") write(`packages/p${s.pkg}/i.ts`, packageSource(plan, s.pkg, s.value));
      else if (s.op === "modify") {
        const r = await post("/v0/modify_test", {
          workspaceId,
          baseRevisionId: revisions[s.base],
          files: { [`packages/p${s.pkg}/i.ts`]: packageSource(plan, s.pkg, s.value) },
        });
        revisions.push(r.revisionId);
      } else {
        const r = await post("/v0/run_test", { workspaceId, revisionId: revisions[s.revision], shards: 1 });
        observe("run", { ok: r.ok, failed: r.failed });
      }
    }
  } finally {
    await remove(workspaceId);
    rmSync(root, { recursive: true, force: true });
  }
};

type Run = { ok: boolean; failed: number };
const link = fc.constantFrom(...LINKS);
const pkg = fc.nat(PACKAGES - 1);
const value = fc.integer({ min: 1, max: 2 });
const modify = (pkg: number, value = 2, base = 0): Step => ({ op: "modify", base, pkg, value });
const run = (revision: number): Step => ({ op: "run", revision });
const all = (l: Link): Array<Link> => Array.from({ length: PACKAGES }, () => l);

oracleProperty<History, Array<number>, Plan>({
  id: "edits-are-tested",
  law: {
    statement:
      "A run reports the failures of the revision it was asked about, however the project's own packages are linked; later edits to the user's own folder do not count.",
    authority: "John (@johnstryder), 2026-12-17: chose monorepo edits being ignored as the next bug to fix",
    limits:
      "Small TypeScript projects under bun test, uploaded from a folder. Third-party packages that load one of the project's own packages, and Python and C++ projects, are not covered here.",
  },
  histories: {
    arbitrary: fc.record({
      uses: fc.array(fc.option(link, { freq: 4 }), { minLength: PACKAGES, maxLength: PACKAGES }),
      tests: fc.array(link, { minLength: PACKAGES, maxLength: PACKAGES }),
      steps: fc.array(
        fc.oneof(
          { weight: 2, arbitrary: fc.record({ op: fc.constant("modify" as const), base: fc.nat(3), pkg, value }) },
          fc.record({ op: fc.constant("folder" as const), pkg, value }),
          { weight: 2, arbitrary: fc.record({ op: fc.constant("run" as const), revision: fc.nat(3) }) },
        ),
        { minLength: 1, maxLength: 7 },
      ),
    }),
    runs: 40,
    fixedSeeds: [1],
    bases: 2,
    states: ["edit breaks a test", "edit of an edit", "own folder changed"],
    constructed: [
      ...LINKS.map((l) => ({
        name: `edit behind ${l}`,
        enters: ["edit breaks a test"],
        build: (): History => ({ uses: all(l), tests: all(l), steps: [run(0), modify(0), run(1), run(0)] }),
      })),
      {
        name: "fix on top of a break",
        enters: ["edit of an edit"],
        build: () => ({ uses: all("hoisted"), tests: all("hoisted"), steps: [modify(0), modify(0, 1, 1), run(2), run(1)] }),
      },
      {
        name: "own folder changed after upload",
        enters: ["own folder changed"],
        build: () => ({ uses: all("isolated"), tests: all("hoisted"), steps: [{ op: "folder", pkg: 0, value: 2 }, run(0)] }),
      },
    ],
  },
  resolve,
  model,
  reached: (plan, _trace, expected) => {
    const firstRun = plan.steps.findIndex((s) => s.op === "run");
    return [
      ...(expected.some((n) => n > 0) ? ["edit breaks a test"] : []),
      ...(firstRun >= 0 && plan.steps.some((s) => s.op === "modify" && s.base > 0) ? ["edit of an edit"] : []),
      ...(plan.steps.slice(0, Math.max(firstRun, 0)).some((s) => s.op === "folder") ? ["own folder changed"] : []),
    ];
  },
  driver,
  check: (_plan, trace: ReadonlyArray<Observation>, expected) =>
    differs(
      "run",
      "your edit is what runs",
      trace.map((o) => [(o.value as Run).ok, (o.value as Run).failed]),
      expected.map((n) => [n === 0, n]),
    ) ?? pass,
  calibrations: [
    {
      name: "old copy tested",
      law: "your edit is what runs",
      history: { constructed: "edit behind hoisted" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ok: true, failed: 0 } })),
    },
  ],
});
