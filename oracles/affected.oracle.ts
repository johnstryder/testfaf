/**
 * Affected-tests oracle.
 *
 * LAW 1 (no false green): for every project and every sequence of edits, an `affected`
 * run reports exactly the tests that would fail if everything ran.
 * LAW 2 (worth having): when everything passed before, all links between files are plain
 * imports, and every edited file is used by some test, `affected` runs exactly the tests
 * that use an edited file.
 *
 * Authority: John (@johnstryder), 2026-12-17: when testfaf can't tell which tests a
 * change touches it runs everything, and it compares with the last fully green run.
 *
 * The real server runs the real tests. The expected answer is arithmetic over the
 * generated project: each module adds its own number to the module it uses, and each
 * test expects the total it had at the start.
 *
 * Amended 2026-12-19 (docs/explore/e2e-selection.md): a test may also reach a module over
 * HTTP, through a server no import leads to, while another test imports the edited module.
 */
import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

const MODULES = 4;
const TESTS = 3;
const PLAIN = ["import", "reexport", "dynamic"] as const;
const HIDDEN = ["alias", "fs"] as const;
/**
 * `http`: the test asks a server for the module's value. The server is spawned by a bun preload
 * and loads modules by name, so no import links the test, or anything a test imports, to it.
 */
type Link = (typeof PLAIN)[number] | (typeof HIDDEN)[number] | "http";

interface History {
  /** Module i uses module `to % i`; module 0 uses nothing. */
  modules: Array<{ link: Link; to: number; alone: boolean }>;
  tests: Array<{ link: Link; to: number }>;
  steps: Array<{ op: "edit" | "delete" | "affected" | "all"; module: number; value: number }>;
}
interface Plan {
  modules: Array<{ link: Link; to: number | null }>;
  tests: Array<{ link: Link; to: number }>;
  steps: History["steps"];
}

const resolve = (h: History): Plan => {
  const gone = new Set<number>();
  return {
    modules: h.modules.map((m, i) => ({ link: m.link, to: i === 0 || m.alone ? null : m.to % i })),
    tests: h.tests.map((t) => ({ link: t.link, to: t.to % MODULES })),
    steps: [
      { op: "all" as const, module: 0, value: 0 },
      ...h.steps.filter((s) => {
        if (s.op === "edit") gone.delete(s.module);
        if (s.op !== "delete") return true;
        if (gone.has(s.module)) return false;
        gone.add(s.module);
        return true;
      }),
      { op: "affected" as const, module: 0, value: 0 },
    ],
  };
};

const START = 1;

interface Expected {
  /** One entry per run. `selected` is null where law 2 makes no claim. */
  runs: Array<{ op: string; failed: number; selected: number | null }>;
}

const model = (plan: Plan): Expected => {
  const own: Array<number | null> = plan.modules.map(() => START);
  const total = (i: number): number | null => {
    const self = own[i]!;
    const { link, to } = plan.modules[i]!;
    if (self === null || to === null) return self;
    // `fs` reads only the other file's own number; the rest load it, with all it uses.
    const below = link === "fs" ? own[to]! : total(to);
    return below === null ? null : self + below;
  };
  const seen = (t: Plan["tests"][number]) => (t.link === "fs" ? own[t.to]! : total(t.to));
  const initial = plan.tests.map(seen);
  const uses = (i: number, target: number): boolean =>
    i === target || (plan.modules[i]!.to !== null && uses(plan.modules[i]!.to!, target));

  const allPlain = [...plan.tests, ...plan.modules.filter((m) => m.to !== null)].every((x) =>
    (PLAIN as ReadonlyArray<string>).includes(x.link),
  );
  let touched = new Set<number>();
  let deleted = false;
  const runs: Expected["runs"] = [];
  for (const s of plan.steps) {
    if (s.op === "edit" || s.op === "delete") {
      own[s.module] = s.op === "edit" ? s.value : null;
      touched.add(s.module);
      if (s.op === "delete") deleted = true;
      continue;
    }
    const failed = plan.tests.filter((t, i) => seen(t) === null || seen(t) !== initial[i]).length;
    const used = [...touched].every((m) => plan.tests.some((t) => uses(t.to, m)));
    const claim = s.op === "affected" && allPlain && !deleted && used && touched.size > 0;
    runs.push({
      op: s.op,
      failed,
      selected: claim ? plan.tests.filter((t) => [...touched].some((m) => uses(t.to, m))).length : null,
    });
    if (failed === 0) {
      touched = new Set();
      deleted = false;
    }
  }
  return { runs };
};

const use = (link: Link, to: number): string =>
  ({
    import: `import { v as d } from "./m${to}";`,
    reexport: `import { v as d } from "./r${to}";`,
    dynamic: `const { v: d } = await import("./m${to}");`,
    alias: `import { v as d } from "@/m${to}";`,
    http: `const d = await (await fetch(process.env.APP_URL + "/${to}")).json();`,
    fs: `import { readFileSync } from "node:fs"; const d = Number(readFileSync(import.meta.dir + "/m${to}.ts", "utf8").match(/own = (\\d+)/)![1]);`,
  })[link];
const moduleSource = (plan: Plan, i: number, own: number): string => {
  const { link, to } = plan.modules[i]!;
  return `${to === null ? "const d = 0;" : use(link, to)}\nconst own = ${own};\nexport const v = own + d;\n`;
};

const { post, remove } = useServer();

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  const totals = plan.modules.map(() => 0);
  plan.modules.forEach(({ link, to }, i) => {
    totals[i] = START + (to === null ? 0 : link === "fs" ? START : totals[to]!);
  });
  const files: Record<string, string> = {
    "tsconfig.json": `{"compilerOptions":{"paths":{"@/*":["./*"]}}}`,
  };
  plan.modules.forEach((_, i) => {
    files[`m${i}.ts`] = moduleSource(plan, i, START);
    files[`r${i}.ts`] = `export * from "./m${i}";`;
  });
  if (plan.tests.some((t) => t.link === "http")) {
    files["bunfig.toml"] = `[test]\npreload = ["./serve.ts"]\n`;
    files["serve.ts"] = [
      `const app = Bun.spawn([process.execPath, "server.ts", String(process.pid)], { cwd: import.meta.dir, stdout: "pipe", stderr: "ignore" });`,
      `app.unref();`,
      `const reader = app.stdout.getReader();`,
      `const { value } = await reader.read();`,
      `reader.releaseLock();`,
      `app.stdout.cancel();`,
      `process.env.APP_URL = "http:/" + "/127.0.0.1:" + new TextDecoder().decode(value).trim();`,
    ].join("\n");
    files["server.ts"] = [
      `const server = Bun.serve({ port: 0, fetch: async (req) => {`,
      `  const name = "./m" + new URL(req.url).pathname.slice(1) + ".ts";`,
      `  try { return Response.json((await import(name)).v); } catch { return new Response("gone", { status: 500 }); }`,
      `} });`,
      // A string, because a bare number is printed in color under FORCE_COLOR.
      `console.log(String(server.port));`,
      `// Stop with the test process that started it.`,
      `setInterval(() => { try { process.kill(Number(process.argv[2]), 0); } catch { process.exit(0); } }, 50);`,
    ].join("\n");
  }
  plan.tests.forEach(({ link, to }, i) => {
    const want = link === "fs" ? START : totals[to]!;
    files[`t${i}.test.ts`] = `import { expect, test } from "bun:test";\n${use(link, to)}\ntest("t", () => expect(d).toBe(${want}));`;
  });
  const { workspaceId } = await post("/v0/upload_test", { files });
  try {
    for (const s of plan.steps) {
      const path = `m${s.module}.ts`;
      if (s.op === "edit") {
        await post("/v0/modify_test", { workspaceId, files: { [path]: moduleSource(plan, s.module, s.value) } });
      } else if (s.op === "delete") {
        await post("/v0/modify_test", { workspaceId, deletePaths: [path] });
      } else {
        const r = await post("/v0/run_test", { workspaceId, mode: s.op, shards: 1, noCache: true });
        observe("run", { op: s.op, ok: r.ok, failed: r.failed, selected: r.totalTestsSelected });
      }
    }
  } finally {
    await remove(workspaceId);
  }
};

type Run = { op: string; ok: boolean; failed: number; selected: number };
const runsOf = (trace: ReadonlyArray<Observation>) => trace.map((o) => o.value as Run);
const link = fc.constantFrom<Link>("import", "import", "reexport", "dynamic", "alias", "fs");
const testLink = fc.constantFrom<Link>("import", "import", "reexport", "dynamic", "alias", "fs", "http");
const s = (op: History["steps"][number]["op"], module = 0, value = 2) => ({ op, module, value });
const plain = (h: History): History => ({
  ...h,
  modules: h.modules.map((m) => ({ ...m, link: "import", alone: true })),
  tests: [0, 0, 1].map((to) => ({ link: "import", to })),
});

oracleProperty<History, Expected, Plan>({
  id: "affected-equals-all",
  law: {
    statement:
      "An affected run reports every test that would fail if everything ran; and when all links are plain imports, only the tests that use an edited file run.",
    authority: "John (@johnstryder), 2026-12-17: when unsure run everything; compare with the last fully green run",
    limits:
      "Small TypeScript projects under bun test; caching off; single edits and deletes by file; HTTP only to a server the preload starts from the workspace. Workspace packages, patches, config files and other languages are covered by unit tests, not here.",
  },
  histories: {
    arbitrary: fc.record({
      modules: fc.array(fc.record({ link, to: fc.nat(3), alone: fc.boolean() }), { minLength: MODULES, maxLength: MODULES }),
      tests: fc.array(fc.record({ link: testLink, to: fc.nat(3) }), { minLength: TESTS, maxLength: TESTS }),
      steps: fc.array(
        fc.record({
          op: fc.constantFrom("edit", "edit", "delete", "affected", "all"),
          module: fc.nat(MODULES - 1),
          value: fc.integer({ min: 1, max: 2 }),
        }),
        { maxLength: 6 },
      ),
    }),
    runs: 40,
    fixedSeeds: [1],
    bases: 2,
    states: ["hidden link", "over HTTP", "deleted", "several edits", "still broken", "skips a test"],
    constructed: [
      {
        name: "path alias",
        enters: ["hidden link"],
        build: (h) => ({ ...plain(h), tests: [1, 0, 1].map((to, i) => ({ link: i ? "import" : "alias", to })), steps: [s("edit", 1)] }),
      },
      {
        name: "file read as data, also imported elsewhere",
        enters: ["hidden link"],
        build: (h) => ({ ...plain(h), tests: [1, 0, 1].map((to, i) => ({ link: i ? "import" : "fs", to })), steps: [s("edit", 1)] }),
      },
      {
        name: "reached over HTTP while another test imports the edit",
        enters: ["over HTTP"],
        build: (h) => ({ ...plain(h), tests: [1, 1, 0].map((to, i) => ({ link: i ? "import" : "http", to })), steps: [s("edit", 1)] }),
      },
      { name: "deleted file", enters: ["deleted"], build: (h) => ({ ...plain(h), steps: [s("delete", 0)] }) },
      { name: "two edits, the first one breaks", enters: ["several edits"], build: (h) => ({ ...plain(h), steps: [s("edit", 0), s("edit", 1, 1)] }) },
      { name: "asking twice without a fix", enters: ["still broken"], build: (h) => ({ ...plain(h), steps: [s("edit", 0), s("affected"), s("edit", 1, 1)] }) },
      { name: "unrelated test is skipped", enters: ["skips a test"], build: (h) => ({ ...plain(h), steps: [s("edit", 1, 1)] }) },
    ],
  },
  resolve,
  model,
  reached: (plan, _trace, expected) => {
    const edits = plan.steps.filter((x) => x.op === "edit" || x.op === "delete");
    return [
      ...([...plan.tests, ...plan.modules.filter((m) => m.to !== null)].some((x) => x.link === "alias" || x.link === "fs") ? ["hidden link"] : []),
      ...(plan.tests.some((x) => x.link === "http") ? ["over HTTP"] : []),
      ...(plan.steps.some((x) => x.op === "delete") ? ["deleted"] : []),
      ...(edits.length > 1 ? ["several edits"] : []),
      ...(expected.runs.filter((r) => r.failed > 0).length > 1 ? ["still broken"] : []),
      ...(expected.runs.some((r) => r.selected !== null && r.selected < TESTS) ? ["skips a test"] : []),
    ];
  },
  driver,
  check: (_plan, trace, expected) => {
    const runs = runsOf(trace);
    return (
      differs(
        "run",
        "no false green",
        runs.map((r) => [r.ok, r.failed]),
        expected.runs.map((r) => [r.failed === 0, r.failed]),
      ) ??
      differs(
        "run",
        "runs only what is needed",
        runs.map((r, i) => (expected.runs[i]?.selected == null ? null : r.selected)),
        expected.runs.map((r) => r.selected),
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "false green",
      law: "no false green",
      history: { constructed: "deleted file" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ...(o.value as Run), ok: true, failed: 0 } })),
    },
    {
      name: "runs everything anyway",
      law: "runs only what is needed",
      history: { constructed: "unrelated test is skipped" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ...(o.value as Run), selected: TESTS } })),
    },
  ],
});
