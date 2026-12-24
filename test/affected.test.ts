import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { RunnerKind } from "../src/schema.ts";
import { DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";
import { pathsInPatch, SnapshotStore, type SnapshotStoreService } from "../src/services/snapshot-store.ts";
import { makeCoreServicesLayer } from "../src/server.ts";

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

  test("runs everything when a config-loaded file that a test also imports reaches the change", () => {
    const setup = { "a.test.ts": `import "./setup"; ${direct}`, "setup.ts": `import { a } from "./src/a"; a();` };
    for (const config of [
      { "vitest.config.ts": `export default { test: { setupFiles: ["./setup.ts"] } }` },
      { "vitest.workspace.ts": `export default [{ test: { setupFiles: ["./setup"] } }]` },
      { "jest.config.json": `{"setupFiles":["<rootDir>/setup.ts"]}` },
    ]) {
      expect(select({ ...setup, ...config }, ["src/a.ts"])).toEqual(ALL);
    }
    const plugin = { "a.test.ts": `import "./plugin"; ${direct}`, "plugin.ts": `import { a } from "./src/a"; a();` };
    expect(select({ ...plugin, "vitest.config.ts": `import p from "./plugin"; export default { plugins: [p] }` }, ["src/a.ts"])).toEqual(ALL);
  });

  test("a test importing a file the graph cannot read is untraced, but data files are leaves", () => {
    const comp = { "a.test.ts": direct, "Comp.vue": `<script setup>import { a } from "./src/a"</script>` };
    expect(select({ ...comp, "z.test.ts": `import C from "./Comp.vue"; C;` }, ["src/a.ts"])).toEqual(ALL);
    const data = { "a.test.ts": direct, "data.json": "{}", "s.css": "" };
    expect(select({ ...data, "z.test.ts": `import d from "./data.json"; import "./s.css"; d;` }, ["src/a.ts"])).toEqual(["a.test.ts"]);
  });

  test("a workspace package counts as untraced even when it is listed as a dependency", () => {
    const files = {
      "package.json": `{"dependencies":{"lib":"workspace:*"}}`,
      "a.test.ts": direct,
      "z.test.ts": `import { l } from "lib"; l();`,
    };
    expect(select(files, ["src/a.ts"])).toEqual(ALL);
  });

  test("resolves workspace packages through package.json exports, main, and subpaths", () => {
    const files = {
      "package.json": `{"dependencies":{"@ws/a":"workspace:*","@ws/b":"workspace:*","@ws/c":"workspace:*"}}`,
      "packages/a/package.json": `{"name":"@ws/a","exports":{".":{"import":"./src/index.ts"},"./util":"./src/util.ts","./*":"./src/*.ts"}}`,
      "packages/a/src/index.ts": `export { a } from "./impl";`,
      "packages/a/src/impl.ts": `export const a = () => 1;`,
      "packages/a/src/util.ts": `export const u = () => 2;`,
      "packages/b/package.json": `{"name":"@ws/b","main":"./src/index.ts"}`,
      "packages/b/src/index.ts": `export const b = () => 3;`,
      "packages/c/package.json": `{"name":"@ws/c","exports":{"types":"./src/index.ts","import":"./dist/index.js"}}`,
      "packages/c/src/index.ts": `export const c = () => 4;`,
      "a.test.ts": `import { a } from "@ws/a"; import { u } from "@ws/a/util"; a(); u();`,
      "z.test.ts": `import { b } from "@ws/b"; import { c } from "@ws/c"; b(); c();`,
    };
    expect(select(files, ["packages/a/src/impl.ts"])).toEqual(["a.test.ts"]);
    expect(select(files, ["packages/a/src/util.ts"])).toEqual(["a.test.ts"]);
    expect(select(files, ["packages/b/src/index.ts"])).toEqual(["z.test.ts"]);
    expect(select(files, ["packages/c/src/index.ts"])).toEqual(["z.test.ts"]);
  });

  test("does not resolve workspace package to a declaration-only .d.ts file", () => {
    const files = {
      "package.json": `{"dependencies":{"@ws/lib":"workspace:*"}}`,
      "packages/lib/package.json": `{"name":"@ws/lib","main":"./dist/index.js","types":"./types/index.d.ts"}`,
      "packages/lib/types/index.d.ts": `export declare const x: number;`,
      "packages/lib/src/index.ts": `export const x = 1;`,
      "a.test.ts": direct,
      "z.test.ts": `import { x } from "@ws/lib"; x;`,
    };
    expect(select(files, ["src/a.ts"])).toEqual(ALL);
  });

  test("resolves workspace packages and aliases through tsconfig paths (including JSONC and extends)", () => {
    const files = {
      "package.json": `{"dependencies":{"@vue/reactivity":"workspace:*","@vue/compiler-sfc":"workspace:*","vue":"workspace:*"}}`,
      "tsconfig.base.json": `{
        // base paths with trailing comma
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@vue/*": ["packages/*/src"],
            "vue": ["packages/vue/src"],
          },
        },
      }`,
      "tsconfig.json": `{"extends":"./tsconfig.base.json"}`,
      // Package main points to dist/ (not in source), like vuejs/core
      "packages/reactivity/package.json": `{"name":"@vue/reactivity","main":"./dist/reactivity.cjs.js"}`,
      "packages/reactivity/src/index.ts": `export { reactive } from "./reactive";`,
      "packages/reactivity/src/reactive.ts": `export const reactive = () => ({});`,
      "packages/compiler-sfc/package.json": `{"name":"@vue/compiler-sfc","main":"./dist/compiler-sfc.cjs.js"}`,
      "packages/compiler-sfc/src/index.ts": `export { compile } from "./template";`,
      "packages/compiler-sfc/src/template.ts": `export const compile = () => "";`,
      "packages/vue/package.json": `{"name":"vue","main":"./dist/vue.cjs.js"}`,
      "packages/vue/src/index.ts": `export { reactive } from "@vue/reactivity";`,
      "a.test.ts": `import { compile } from "@vue/compiler-sfc"; compile();`,
      "z.test.ts": `import { reactive } from "vue"; reactive();`,
    };
    expect(select(files, ["packages/compiler-sfc/src/template.ts"])).toEqual(["a.test.ts"]);
    expect(select(files, ["packages/reactivity/src/reactive.ts"])).toEqual(["z.test.ts"]);
  });

  test("resolves workspace packages and aliases through vitest resolve.alias (object and array forms)", () => {
    const baseFiles = {
      "package.json": `{"dependencies":{"@vue/reactivity":"workspace:*","@vue/compiler-sfc":"workspace:*"}}`,
      "packages/reactivity/package.json": `{"name":"@vue/reactivity","main":"./dist/reactivity.cjs.js"}`,
      "packages/reactivity/src/index.ts": `export { reactive } from "./reactive";`,
      "packages/reactivity/src/reactive.ts": `export const reactive = () => ({});`,
      "packages/compiler-sfc/package.json": `{"name":"@vue/compiler-sfc","main":"./dist/compiler-sfc.cjs.js"}`,
      "packages/compiler-sfc/src/index.ts": `export { compile } from "./template";`,
      "packages/compiler-sfc/src/template.ts": `export const compile = () => "";`,
      "a.test.ts": `import { compile } from "@vue/compiler-sfc"; compile();`,
      "z.test.ts": `import { reactive } from "@vue/reactivity"; reactive();`,
    };
    // Object form with path.resolve(__dirname, ...) and fileURLToPath(new URL(..., import.meta.url))
    const objConfig = `
      import path from "node:path";
      import { fileURLToPath } from "node:url";
      export default {
        resolve: {
          alias: {
            "@vue/reactivity": path.resolve(__dirname, "packages/reactivity/src"),
            "@vue/compiler-sfc": fileURLToPath(new URL("./packages/compiler-sfc/src", import.meta.url)),
          },
        },
      };
    `;
    expect(select({ ...baseFiles, "vitest.config.ts": objConfig }, ["packages/compiler-sfc/src/template.ts"])).toEqual([
      "a.test.ts",
    ]);
    // Array form with RegExp find
    const arrConfig = `
      export default {
        resolve: {
          alias: [
            { find: /^@vue\\/(.+)$/, replacement: "./packages/$1/src" },
          ],
        },
      };
    `;
    expect(select({ ...baseFiles, "vitest.config.ts": arrConfig }, ["packages/compiler-sfc/src/template.ts"])).toEqual([
      "a.test.ts",
    ]);
    expect(select({ ...baseFiles, "vitest.config.ts": arrConfig }, ["packages/reactivity/src/reactive.ts"])).toEqual([
      "z.test.ts",
    ]);
  });

  test("an aliased import of an unreadable file still marks the importer unclear", () => {
    const files = {
      "tsconfig.json": `{"compilerOptions":{"paths":{"@/*":["./*"]}}}`,
      "Comp.vue": `<script setup>import { a } from "./src/a"</script>`,
      "a.test.ts": direct,
      "z.test.ts": `import C from "@/Comp.vue"; C;`,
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

test("the last green run only counts for the runner that proved it", async () => {
  const dataDir = Fs.mkdtempSync(Path.join(root, "db-"));
  const withStore = <A>(f: (store: SnapshotStoreService) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* f(yield* SnapshotStore);
      }).pipe(Effect.provide(makeCoreServicesLayer({ dataDir }))),
    );
  const files = { "package.json": `{"devDependencies":{"vitest":"3"}}`, "a.test.ts": direct, "src/a.ts": "export const a = () => 1;" };
  const { workspaceId, first, next } = await withStore((store) =>
    Effect.gen(function* () {
      const { workspaceId, revision: first } = yield* store.createWorkspace({ files });
      const { revision: next } = yield* store.modifyWorkspace({ workspaceId, files: { "src/a.ts": "export const a = () => 2;" } });
      return { workspaceId, first, next };
    }),
  );
  expect(first.detected.kind).toBe("vitest");
  // A database from before green runs were kept per runner, where only the detected runner could prove a revision green.
  const legacy = new Database(Path.join(dataDir, "testfaf.db"));
  legacy.exec("CREATE TABLE IF NOT EXISTS green_revisions (revision_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)");
  legacy.query("INSERT INTO green_revisions VALUES (?1, ?2)").run(first.revisionId, workspaceId);
  legacy.close();

  const result = await withStore((store) =>
    Effect.gen(function* () {
      const before = { vitest: yield* store.changesSinceGreen(next, "vitest"), bun: yield* store.changesSinceGreen(next, "bun") };
      yield* store.markGreen(next, "bun");
      return { before, vitest: yield* store.changesSinceGreen(next, "vitest"), bun: yield* store.changesSinceGreen(next, "bun") };
    }),
  );
  expect(result).toEqual({ before: { vitest: ["src/a.ts"], bun: null }, vitest: ["src/a.ts"], bun: [] });
});

const boundary = (files: Record<string, string>, runner: RunnerKind = "vitest", allTests = ALL) => {
  const rootDir = Fs.mkdtempSync(Path.join(root, "b-"));
  for (const [f, content] of Object.entries({ "src/a.ts": "", "z.test.ts": "", ...files })) {
    Fs.mkdirSync(Path.dirname(Path.join(rootDir, f)), { recursive: true });
    Fs.writeFileSync(Path.join(rootDir, f), content);
  }
  return Effect.runSync(
    Effect.gen(function* () {
      const graph = yield* DependencyGraph;
      return yield* graph.boundaryTests({ rootDir, runner, allTests });
    }).pipe(Effect.provide(DependencyGraphLive)),
  );
};

describe("boundary tests", () => {
  test("a test that reaches the code over the network runs whenever source changes, even when another test imports the change", () => {
    for (const source of [
      `const r = await fetch("http://127.0.0.1:3000/a"); r;`,
      `await fetch(process.env.APP_URL + "/a");`,
      `import request from "supertest"; request;`,
      `import http from "node:http"; http;`,
      `import axios from "axios"; axios;`,
      `const ws = new WebSocket(url); ws;`,
      `const url = "http://localhost:8787"; url;`,
      `// @testfaf-boundary: hits the dev server started by globalSetup`,
    ]) {
      expect(select({ "a.test.ts": direct, "z.test.ts": source }, ["src/a.ts"])).toEqual(ALL);
    }
  });

  test("a test helper only tests use makes its tests boundary tests", () => {
    const files = {
      "a.test.ts": direct,
      "z.test.ts": `import { get } from "./lib/client"; await get("/a");`,
      "lib/client.ts": `export const get = (p: string) => fetch("http://127.0.0.1:3000" + p);`,
    };
    expect(select(files, ["src/a.ts"])).toEqual(ALL);
  });

  test("app code that calls the network does not make the tests that import it boundary tests", () => {
    const files = {
      "a.test.ts": direct,
      "z.test.ts": `import { get } from "./src/client"; get;`,
      "src/client.ts": `export const get = (p: string) => fetch("https://api.example.com" + p);`,
      "src/index.ts": `import { get } from "./client"; get("/");`,
    };
    expect(select(files, ["src/a.ts"])).toEqual(["a.test.ts"]);
  });

  test("a change to tests alone does not pull in boundary tests", () => {
    const files = { "a.test.ts": direct, "z.test.ts": `await fetch("http://127.0.0.1:3000/a");` };
    expect(select(files, ["a.test.ts"])).toEqual(["a.test.ts"]);
  });

  test("boundary tests per runner", () => {
    const js = { "a.test.ts": direct, "z.test.ts": `await fetch("http://127.0.0.1:3000/a");` };
    expect(boundary(js)).toEqual(["z.test.ts"]);
    expect(boundary({ "a.test.ts": direct })).toEqual([]);
    expect(boundary({ "e2e/a.spec.ts": "" }, "playwright", ["e2e/a.spec.ts"])).toEqual(["e2e/a.spec.ts"]);
    expect(boundary({ "src/a.cy.tsx": "" }, "cypress", ["src/a.cy.tsx"])).toEqual(["src/a.cy.tsx"]);
    const py = ["tests/test_api.py", "tests/test_unit.py"];
    const live = { "tests/test_api.py": "import httpx\n", "tests/test_unit.py": "from app import add\n" };
    expect(boundary(live, "pytest", py)).toEqual(["tests/test_api.py"]);
    const conftest = { ...live, "tests/test_api.py": "", "tests/conftest.py": "import requests\n" };
    expect(boundary(conftest, "pytest", py)).toEqual(py);
    expect(boundary({ "tests/test_unit.py": "# @testfaf-boundary\n" }, "pytest", py)).toEqual(["tests/test_unit.py"]);
  });
});
