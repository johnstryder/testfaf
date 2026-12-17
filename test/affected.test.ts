import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { RunnerKind } from "../src/schema.ts";
import { DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";
import { pathsInPatch } from "../src/services/snapshot-store.ts";

// Random projects and edit sequences are covered by oracles/affected.oracle.ts.
const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-affected-"));
afterAll(() => Fs.rmSync(root, { recursive: true, force: true }));

const select = (files: Record<string, string>, changedFiles: Array<string>, runner: RunnerKind = "vitest") => {
  const rootDir = Fs.mkdtempSync(Path.join(root, "p-"));
  for (const [f, content] of Object.entries({ "src/a.ts": "", "z.test.ts": "", ...files })) {
    Fs.mkdirSync(Path.dirname(Path.join(rootDir, f)), { recursive: true });
    Fs.writeFileSync(Path.join(rootDir, f), content);
  }
  const allTests = ["a.test.ts", "z.test.ts"];
  return Effect.runSync(
    Effect.gen(function* () {
      const graph = yield* DependencyGraph;
      return (yield* graph.selectAffectedTests({ rootDir, runner, allTests, changedFiles })).selected;
    }).pipe(Effect.provide(DependencyGraphLive)),
  );
};
const ALL = ["a.test.ts", "z.test.ts"];
const direct = `import { a } from "./src/a"; a();`;

describe("affected selection", () => {
  test("skips unrelated tests, however the import is written", () => {
    for (const source of [
      direct,
      `import{a}from"./src/a";a();`,
      `import {\n  a, // don't split; "this"\n} from "./src/a.js";\na();`,
      `const { a } = require("./src/a"); a();`,
      `const m = await import("./src/a"); m.a();`,
      `import "./src/a";`,
      `vi.mock("./src/a");`,
    ]) {
      expect(select({ "a.test.ts": source }, ["src/a.ts"])).toEqual(["a.test.ts"]);
    }
  });

  test("installed packages and import.meta.env do not force extra runs", () => {
    const files = {
      "package.json": `{"devDependencies":{"vitest":"3"}}`,
      "a.test.ts": direct,
      "z.test.ts": `import { test } from "vitest"; import path from "node:path"; test(path.sep, () => import.meta.env);`,
    };
    expect(select(files, ["src/a.ts"])).toEqual(["a.test.ts"]);
  });

  test("also runs a test whose dependencies cannot be traced", () => {
    for (const source of [
      `import { a } from "@app/a"; a();`,
      `const name = "a"; await import(\`./src/\${name}\`);`,
      `import { readFileSync } from "node:fs"; readFileSync("src/a.ts");`,
      `new URL("./src/a.ts", import.meta.url);`,
      `import { x } from "./missing"; x();`,
      `import { broken from`,
    ]) {
      expect(select({ "a.test.ts": direct, "z.test.ts": source }, ["src/a.ts"])).toEqual(ALL);
    }
  });

  test("runs everything for changes that can reach any test", () => {
    const setup = { "a.test.ts": direct, "setup.ts": `import { a } from "./src/a"; a();` };
    expect(select({ ...setup, "vitest.config.ts": `export default { test: { setupFiles: ["./setup.ts"] } }` }, ["src/a.ts"])).toEqual(ALL);
    for (const changed of ["package.json", "packages/x/tsconfig.json", "jest.config.ts", ".env", "__mocks__/a.ts", "src/unused.ts", "src/deleted.ts"]) {
      const files: Record<string, string> = { "a.test.ts": direct };
      if (changed !== "src/deleted.ts") files[changed] = changed.endsWith("json") ? "{}" : "";
      expect(select(files, [changed])).toEqual(ALL);
    }
  });

  test("a workspace package counts as untraced even when it is listed as a dependency", () => {
    const files = {
      "package.json": `{"dependencies":{"lib":"workspace:*"}}`,
      "a.test.ts": direct,
      "z.test.ts": `import { l } from "lib"; l();`,
    };
    expect(select(files, ["src/a.ts"])).toEqual(ALL);
  });

  test("runs everything for languages whose imports are not traced", () => {
    expect(select({ "a.test.ts": direct }, ["src/a.ts"], "pytest")).toEqual(ALL);
  });
});

test("a patch reports deleted, renamed and mode-only files", () => {
  const patch = [
    "diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
    "diff --git a/old.ts b/new.ts", "similarity index 100%", "rename from old.ts", "rename to new.ts",
    "diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755", "",
  ].join("\n");
  expect([...pathsInPatch(patch)].sort()).toEqual(["gone.ts", "new.ts", "old.ts", "run.sh"]);
});
