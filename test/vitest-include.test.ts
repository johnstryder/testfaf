import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";

const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-vitest-include-"));
const web = makeWebHandler({ dataDir: Path.join(root, "data"), maxConcurrency: 2 });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(root, { recursive: true, force: true });
});

const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(root, "p-"));
  for (const [rel, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), content);
  }
  return dir;
};

const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const detect = (files: Record<string, string>) =>
  Effect.runSync(detector.detect(project(files)));

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "^4.0.0" } });

describe("vitest test file discovery", () => {
  test("follows vitest default include and excludes helpers and *.bench.ts in __tests__", () => {
    const d = detect({
      "package.json": PKG,
      "packages/compiler-core/__tests__/parse.spec.ts": "",
      "packages/compiler-core/__tests__/testUtils.ts": "",
      "packages/compiler-sfc/__tests__/compile.spec.ts": "",
      "packages/compiler-sfc/__tests__/utils.ts": "",
      "packages/compiler-ssr/__tests__/utils.ts": "",
      "packages/runtime-core/__tests__/apiWatch.spec.ts": "",
      "packages/runtime-core/__tests__/apiWatch.bench.ts": "",
      "packages/server-renderer/__tests__/createBuffer.bench.ts": "",
      "packages/server-renderer/__tests__/unrollBuffer.bench.ts": "",
      "packages/vue-compat/__tests__/utils.ts": "",
      "src/a.test.tsx": "",
      "src/b.spec.mts": "",
      "src/c.test.cjs": "",
      "src/d.spec.jsx": "",
      "src/helper.ts": "",
    });
    expect(d.kind).toBe("vitest");
    expect(d.testFiles).toEqual([
      "packages/compiler-core/__tests__/parse.spec.ts",
      "packages/compiler-sfc/__tests__/compile.spec.ts",
      "packages/runtime-core/__tests__/apiWatch.spec.ts",
      "src/a.test.tsx",
      "src/b.spec.mts",
      "src/c.test.cjs",
      "src/d.spec.jsx",
    ]);
  });

  test("excludes default vitest exclude patterns (cypress, config files)", () => {
    const d = detect({
      "package.json": PKG,
      "src/app.test.ts": "",
      "cypress/e2e/login.test.ts": "",
      "vite.config.test.ts": "",
    });
    expect(d.testFiles).toEqual(["src/app.test.ts"]);
  });

  test("honors custom test.include in vitest.config.ts and vite.config.ts", () => {
    const files = {
      "package.json": PKG,
      "tests/unit/math.ts": "",
      "tests/unit/helper.js": "",
      "src/ignored.test.ts": "",
    };
    expect(
      detect({
        ...files,
        "vitest.config.ts": `import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/unit/**/*.ts"],
  },
});`,
      }).testFiles,
    ).toEqual(["tests/unit/math.ts"]);

    expect(
      detect({
        ...files,
        "vite.config.ts": `export default defineConfig(() => ({
  test: {
    include: ["tests/unit/**/*.?(c|m)[jt]s"],
  },
}));`,
      }).testFiles,
    ).toEqual(["tests/unit/helper.js", "tests/unit/math.ts"]);
  });

  test("honors ...configDefaults.include and ...configDefaults.exclude", () => {
    const d = detect({
      "package.json": PKG,
      "vitest.config.ts": `import { configDefaults, defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [...configDefaults.include, "custom/**/*.check.ts"],
    exclude: [...configDefaults.exclude, "**/slow/**"],
  },
});`,
      "src/a.test.ts": "",
      "src/slow/b.test.ts": "",
      "custom/c.check.ts": "",
      "src/__tests__/utils.ts": "",
    });
    expect(d.testFiles).toEqual(["custom/c.check.ts", "src/a.test.ts"]);
  });

  test("honors test.exclude overriding defaults", () => {
    const d = detect({
      "package.json": PKG,
      "vitest.config.ts": `export default {
  test: {
    exclude: ["**/integration/**", "**/*.e2e.spec.ts"],
  },
};`,
      "src/a.test.ts": "",
      "src/integration/b.test.ts": "",
      "src/c.e2e.spec.ts": "",
    });
    expect(d.testFiles).toEqual(["src/a.test.ts"]);
  });

  test("honors test.dir and top-level root", () => {
    const base = {
      "package.json": PKG,
      "root.test.ts": "",
      "src/a.test.ts": "",
      "app/b.test.ts": "",
    };
    expect(
      detect({ ...base, "vitest.config.ts": `export default { test: { dir: "src" } };` }).testFiles,
    ).toEqual(["src/a.test.ts"]);
    expect(
      detect({ ...base, "vitest.config.ts": `export default { root: "app" };` }).testFiles,
    ).toEqual(["app/b.test.ts"]);
  });

  test("honors test.projects with inline configs and globbed packages", () => {
    const dInline = detect({
      "package.json": PKG,
      "vitest.config.ts": `export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: "unit", include: ["packages/**/__tests__/**/*.spec.ts"] } },
      { extends: true, test: { name: "extra", include: ["extra/**/*.check.ts"] } },
    ],
  },
});`,
      "packages/core/__tests__/a.spec.ts": "",
      "packages/core/__tests__/utils.ts": "",
      "packages/core/__tests__/a.bench.ts": "",
      "extra/b.check.ts": "",
      "other/c.test.ts": "",
    });
    expect(dInline.testFiles).toEqual([
      "extra/b.check.ts",
      "packages/core/__tests__/a.spec.ts",
    ]);

    const dGlob = detect({
      "package.json": PKG,
      "vitest.config.ts": `export default { test: { projects: ["packages/*"] } };`,
      "packages/a/vitest.config.ts": `export default { test: { include: ["src/**/*.spec.ts"] } };`,
      "packages/a/src/one.spec.ts": "",
      "packages/a/src/one.test.ts": "",
      "packages/b/vitest.config.ts": `export default {};`,
      "packages/b/two.test.ts": "",
      "packages/b/__tests__/helper.ts": "",
      "outside.test.ts": "",
    });
    expect(dGlob.testFiles).toEqual([
      "packages/a/src/one.spec.ts",
      "packages/b/two.test.ts",
    ]);
  });

  test("falls back to default vitest include when config include is computed", () => {
    const d = detect({
      "package.json": PKG,
      "vitest.config.ts": `export default defineConfig({
  test: {
    include: getIncludePatterns(),
  },
});`,
      "src/__tests__/a.spec.ts": "",
      "src/__tests__/utils.ts": "",
      "src/__tests__/perf.bench.ts": "",
    });
    expect(d.testFiles).toEqual(["src/__tests__/a.spec.ts"]);
  });

  test("real vitest run counts only actual test files and skips helpers and benchmarks", async () => {
    const dir = project({
      "package.json": PKG,
      "packages/core/__tests__/math.spec.ts": `import { expect, test } from "vitest";
import { double } from "./testUtils.ts";
test("doubles", () => expect(double(2)).toBe(4));
`,
      "packages/core/__tests__/testUtils.ts": `export const double = (n: number) => n * 2;\n`,
      "packages/core/__tests__/math.bench.ts": `import { bench } from "vitest";
bench("noop", () => {});
`,
    });
    Fs.symlinkSync(Path.resolve(import.meta.dir, "../node_modules"), Path.join(dir, "node_modules"));

    const post = async (path: string, body: unknown) =>
      (await (
        await web.handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      ).json()) as any;

    const uploaded = await post("/v0/upload_test", { sourceDir: dir });
    expect(uploaded.detected.kind).toBe("vitest");
    expect(uploaded.detected.testFiles).toEqual(["packages/core/__tests__/math.spec.ts"]);

    const run = await post("/v0/run_test", {
      workspaceId: uploaded.workspaceId,
      mode: "all",
      shards: 2,
    });
    expect(run.ok).toBe(true);
    expect(run.totalTestsInRepo).toBe(1);
    expect(run.totalTestsSelected).toBe(1);
    expect(run.passed).toBe(1);
  }, 30_000);
});
