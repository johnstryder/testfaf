/**
 * C++ oracle.
 *
 * LAW (built from what is there): a C++ run reports exactly the tests that fail when the
 * program is built from the files of the revision it was asked about. Code that does not
 * compile is never green, and neither is a project whose tests were not found.
 *
 * Authority: John (@johnstryder), 2026-12-17: "Rebuild before testing".
 *
 * Real cmake, compiler and ctest. The expected answer is a count: test i passes while
 * source file i still returns the number it had at the start.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { useServer } from "./server.ts";

const TESTS = 2;
const FIRST = 1;
const BROKEN = 0; // Written as code that does not compile.

type Step =
  | { op: "modify"; base: number; file: number; value: number }
  | { op: "run"; revision: number; mode: "all" | "affected" };
interface History {
  /** What the sources hold at upload; the tests always want FIRST. */
  start: Array<number>;
  /** Whether the user built the project before that, with every value still FIRST. */
  built: boolean;
  /** Whether ctest knows the tests by their file names. */
  named: boolean;
  steps: Array<Step>;
}

const resolve = (h: History): History => {
  let revisions = 1;
  return {
    ...h,
    steps: h.steps.map((s) =>
      s.op === "modify" ? { ...s, base: s.base % revisions++ } : { ...s, revision: s.revision % revisions },
    ),
  };
};

type Answer = { ok: boolean; failed: number | "does not compile" };
const model = (h: History): Array<Answer> => {
  const revisions = [h.start];
  const answers: Array<Answer> = [];
  for (const s of h.steps) {
    if (s.op === "modify") {
      revisions.push(revisions[s.base]!.map((v, i) => (i === s.file ? s.value : v)));
      continue;
    }
    const held = revisions[s.revision]!;
    const failed = held.filter((v) => v !== FIRST).length;
    answers.push({ ok: failed === 0, failed: held.includes(BROKEN) ? "does not compile" : failed });
  }
  return answers;
};

const { post, remove } = useServer();
const source = (value: number) => (value === BROKEN ? "int value() { return" : `int value() { return ${value}; }\n`);

const driver = async (h: History, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "testfaf-cpp-oracle-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const targets = Array.from({ length: TESTS }, (_, i) => i);
  write(
    "CMakeLists.txt",
    `cmake_minimum_required(VERSION 3.16)\n# ${root}\nproject(x CXX)\nenable_testing()\n` +
      targets
        .map(
          (i) =>
            `add_executable(t${i}_test tests/t${i}_test.cpp src/v${i}.cpp)\nadd_test(NAME ${h.named ? `t${i}_test` : `Suite.Case${i}`} COMMAND t${i}_test)\n`,
        )
        .join(""),
  );
  for (const i of targets) {
    write(`tests/t${i}_test.cpp`, `int value();\nint main() { return value() == ${FIRST} ? 0 : 1; }\n`);
    write(`src/v${i}.cpp`, source(FIRST));
  }
  if (h.built) {
    execFileSync("cmake", ["-B", "build"], { cwd: root, stdio: "ignore" });
    execFileSync("cmake", ["--build", "build"], { cwd: root, stdio: "ignore" });
  }
  h.start.forEach((v, i) => write(`src/v${i}.cpp`, source(v)));

  const uploaded = await post("/v0/upload_test", { sourceDir: root });
  const workspaceId = uploaded.workspaceId;
  const revisions = [uploaded.revisionId];
  try {
    for (const s of h.steps) {
      if (s.op === "modify") {
        const r = await post("/v0/modify_test", {
          workspaceId,
          baseRevisionId: revisions[s.base],
          files: { [`src/v${s.file}.cpp`]: source(s.value) },
        });
        revisions.push(r.revisionId);
      } else {
        const r = await post("/v0/run_test", { workspaceId, revisionId: revisions[s.revision], mode: s.mode });
        const said = (r.shards as Array<{ stderr: string }>).map((x) => x.stderr).join("\n");
        observe("run", { ok: r.ok, failed: said.includes("does not build") ? "does not compile" : r.failed });
      }
    }
  } finally {
    await remove(workspaceId);
    rmSync(root, { recursive: true, force: true });
  }
};

const value = fc.constantFrom(FIRST, FIRST, 2, BROKEN);
const run = (revision: number, mode: "all" | "affected" = "all"): Step => ({ op: "run", revision, mode });
const modify = (file: number, value: number, base = 0): Step => ({ op: "modify", base, file, value });
const good = [FIRST, FIRST];

oracleProperty<History, Array<Answer>, History>({
  id: "cpp-is-rebuilt",
  law: {
    statement:
      "A C++ run reports the failures of the program built from the revision's own files; code that does not compile, or tests that are not found, are never green.",
    authority: "John (@johnstryder), 2026-12-17: rebuild before testing",
    limits: "Small CMake projects under ctest on one machine. GoogleTest programs are covered by unit tests.",
  },
  histories: {
    arbitrary: fc.record({
      start: fc.array(value, { minLength: TESTS, maxLength: TESTS }),
      built: fc.boolean(),
      named: fc.boolean(),
      steps: fc.array(
        fc.oneof(
          fc.record({ op: fc.constant("modify" as const), base: fc.nat(2), file: fc.nat(TESTS - 1), value }),
          fc.record({ op: fc.constant("run" as const), revision: fc.nat(2), mode: fc.constantFrom("all" as const, "affected" as const) }),
        ),
        { minLength: 1, maxLength: 4 },
      ),
    }),
    runs: 6,
    fixedSeeds: [1],
    bases: 1,
    states: ["edited after a pass", "built before a change", "never built", "does not compile", "test named unlike its file"],
    constructed: [
      { name: "edit breaks a test", enters: ["edited after a pass"], build: () => ({ start: good, built: true, named: true, steps: [run(0), modify(0, 2), run(1, "affected"), run(0)] }) },
      { name: "uploaded with an old build", enters: ["built before a change"], build: () => ({ start: [2, FIRST], built: true, named: true, steps: [run(0)] }) },
      { name: "uploaded without a build", enters: ["never built"], build: () => ({ start: [2, FIRST], built: false, named: true, steps: [run(0)] }) },
      { name: "edit does not compile", enters: ["does not compile"], build: () => ({ start: good, built: true, named: true, steps: [modify(1, BROKEN), run(1)] }) },
      { name: "test has another name than its file", enters: ["test named unlike its file"], build: () => ({ start: [2, 2], built: true, named: false, steps: [run(0)] }) },
    ],
  },
  resolve,
  model,
  reached: (h, _trace, expected) => {
    const firstPass = h.steps.findIndex((s) => s.op === "run") >= 0 && expected[0]?.ok;
    const ran = expected.length > 0;
    return [
      ...(firstPass && h.steps.slice(h.steps.findIndex((s) => s.op === "run")).some((s) => s.op === "modify") ? ["edited after a pass"] : []),
      ...(ran && h.built && h.start.some((v) => v !== FIRST) ? ["built before a change"] : []),
      ...(ran && !h.built ? ["never built"] : []),
      ...(expected.some((a) => a.failed === "does not compile") ? ["does not compile"] : []),
      ...(ran && !h.named ? ["test named unlike its file"] : []),
    ];
  },
  driver,
  check: (_h, trace, expected) =>
    differs("run", "built from what is there", trace.map((o) => o.value), expected) ?? pass,
  calibrations: [
    {
      name: "old program tested",
      law: "built from what is there",
      history: { constructed: "edit breaks a test" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ok: true, failed: 0 } })),
    },
  ],
});
