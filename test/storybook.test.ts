import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { RunnerKind } from "../src/schema.ts";
import { parseFileTimings, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { DependencyGraph, DependencyGraphLive } from "../src/services/graph.ts";
import { suitesToRun } from "../src/services/orchestrator.ts";

const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-storybook-"));
afterAll(() => Fs.rmSync(root, { recursive: true, force: true }));

const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(root, "p-"));
  for (const [rel, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), content);
  }
  return dir;
};
const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const detect = (files: Record<string, string>, override?: RunnerKind) =>
  Effect.runSync(detector.detect(project(files), override));

/** What `storybook init` (11.1) writes into vite.config.ts. */
const plugin = (options = `{ configDir: path.join(import.meta.dirname, '.storybook') }`) =>
  `import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
export default { test: { projects: [{ extends: true, plugins: [storybookTest(${options})], test: { name: 'storybook' } }] } };`;
const main = (stories: string) => `export default defineMain({ ${stories}, "framework": "@storybook/react-vite" });`;
const base = {
  "package.json": `{"devDependencies":{"vitest":"^5.1.2","@storybook/addon-vitest":"^11.1.0"}}`,
  "vite.config.ts": plugin(),
  ".storybook/main.ts": main(`"stories": ["../src/**/*.mdx", "../src/**/*.stories.@(js|jsx|mjs|ts|tsx)"]`),
  "src/Button.stories.tsx": "",
  "src/Docs.mdx": "",
  "other/Button.stories.tsx": "",
};

describe("Storybook stories under vitest", () => {
  test("are found where .storybook/main says, next to the unit tests", () => {
    const d = detect({ ...base, "src/math.test.ts": "" });
    expect(d.kind).toBe("vitest");
    expect(d.testFiles).toEqual(["src/Button.stories.tsx", "src/math.test.ts"]);
  });

  test("are not tests without the vitest plugin", () => {
    for (const config of ["export default {};", `// ${plugin().replace("\n", " ")}`]) {
      expect(detect({ ...base, "vite.config.ts": config }).testFiles).toEqual([]);
    }
  });

  test("every way to write `stories`", () => {
    const found = (stories: string) => detect({ ...base, "src/a.story.ts": "", ".storybook/main.ts": main(stories) }).testFiles;
    const both = ["other/Button.stories.tsx", "src/Button.stories.tsx"];
    expect(found(`stories: ['../other/**/*.stories.tsx', // don't stop here\n '../src/**/*.(stories|story).@(ts|tsx)']`)).toEqual([...both, "src/a.story.ts"]);
    expect(found(`stories: [{ directory: "../src", titlePrefix: "UI" }]`)).toEqual(["src/Button.stories.tsx"]);
    expect(found(`stories: [{ directory: "../src", files: "*.story.{ts,tsx}" }]`)).toEqual(["src/a.story.ts"]);
    // Computed: the usual names, anywhere in the project.
    expect(found("stories: [...shared, '../src/*.stories.tsx']")).toEqual(both);
    expect(found("stories: getStories()")).toEqual(both);
  });

  test("a config folder with another name", () => {
    const { ".storybook/main.ts": text, ...rest } = base;
    const files = { ...rest, "config/sb/main.ts": text.replaceAll("../src", "../../src") };
    for (const dir of ["'config/sb'", "path.join(dirname, 'config', 'sb')", "`${dirname}/config/sb`"]) {
      const options = `{ configDir: ${dir}, storybookScript: 'npm run storybook' }`;
      expect(detect({ ...files, "vite.config.ts": plugin(options) }).testFiles).toEqual(["src/Button.stories.tsx"]);
    }
  });

  test("a package's stories count only when the root vitest config includes it", () => {
    const files = (rootConfig: string) => ({
      "package.json": base["package.json"],
      "vitest.config.ts": rootConfig,
      "packages/ui/vitest.config.ts": plugin(),
      "packages/ui/.storybook/main.ts": base[".storybook/main.ts"],
      "packages/ui/src/Button.stories.tsx": "",
    });
    const stories = ["packages/ui/src/Button.stories.tsx"];
    expect(detect(files(`export default { test: { projects: ["packages/*"] } };`)).testFiles).toEqual(stories);
    expect(detect(files(`export default { test: { projects: ["./packages/ui/vitest.config.ts"] } };`)).testFiles).toEqual(stories);
    expect(detect(files("export default {};")).testFiles).toEqual([]);
  });

  test.each<[RunnerKind, string]>([["jest", "jest"], ["rstest", "@rstest/core"]])("run beside %s unit tests", (runner, dep) => {
    const files = {
      ...base,
      "package.json": `{"scripts":{"test":"${runner}"},"devDependencies":{"${dep}":"*","vitest":"5"}}`,
      "src/math.test.ts": "",
      "src/v.test.ts": `import { test } from "vitest";`,
    };
    const suites = suitesToRun(detect(files), "all", false).map((s) => [s.kind, s.testFiles]);
    expect(suites).toEqual([
      [runner, ["src/math.test.ts", "src/v.test.ts"]],
      ["vitest", ["src/Button.stories.tsx"]],
    ]);
    expect(detect(files, "vitest").testFiles).toEqual(["src/Button.stories.tsx", "src/v.test.ts"]);
  });

  test("only shards with stories get the reporter that lets the browser reach linked packages", () => {
    const cmd = (file: string) =>
      detector.buildShardCommand({ rootDir: "/x", runner: "vitest", files: [file], shardIndex: 0, shardCount: 1 }).cmd;
    const reporter = cmd("src/A.stories.tsx").find((a) => a.endsWith("storybook-reporter.mjs"));
    expect(Fs.existsSync(reporter!.replace("--reporter=", ""))).toBe(true);
    expect(cmd("src/a.test.ts").join(" ")).not.toContain("storybook");
  });

  test("counts and times from vitest 5.1 with the addon", () => {
    const none = "\n ↓ |storybook (chromium)| src/A.stories.tsx (0 test)\n\n Test Files  1 skipped (1)\n      Tests  no tests\n";
    expect(detector.parseOutput("vitest", none, "", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
    expect(detector.parseOutput("vitest", none, "", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
    const line = " ❯ |storybook (chromium)| src/A.stories.tsx (2 tests | 1 failed) 224ms";
    expect(parseFileTimings("vitest", line, "", ["src/A.stories.tsx"])).toEqual({ "src/A.stories.tsx": 224 });
  });
});

describe("affected with stories", () => {
  const files = {
    ...base,
    ".storybook/preview.ts": `import "../src/theme";`,
    "src/theme.ts": "",
    "src/Button.tsx": "",
    "src/Card.tsx": "",
    "src/Button.stories.tsx": `import preview from "../.storybook/preview"; import "./Button"; import "./theme";`,
    "src/Card.stories.tsx": `import "./Card";`,
  };
  const select = (changed: string, extra: Record<string, string> = {}) => {
    const rootDir = project({ ...files, ...extra });
    const allTests = Effect.runSync(detector.detect(rootDir)).testFiles;
    return Effect.runSync(
      DependencyGraph.pipe(
        Effect.flatMap((g) => g.selectAffectedTests({ rootDir, runner: "vitest", allTests, changedFiles: [changed] })),
        Effect.provide(DependencyGraphLive),
      ),
    ).selected;
  };
  const all = ["src/Button.stories.tsx", "src/Card.stories.tsx"];

  test("narrows to the stories that import the change", () => {
    expect(select("src/Card.tsx")).toEqual(["src/Card.stories.tsx"]);
  });

  test("runs every story for the preview and what it imports, even if a story imports it too", () => {
    expect(select(".storybook/preview.ts")).toEqual(all);
    expect(select("src/theme.ts")).toEqual(all);
  });

  test("always runs stories the graph cannot read", () => {
    const svelte = {
      ".storybook/main.ts": main(`stories: ["../src/**/*.stories.@(tsx|svelte)"]`),
      "src/S.stories.svelte": "",
    };
    expect(select("src/Card.tsx", svelte)).toEqual(["src/Card.stories.tsx", "src/S.stories.svelte"]);
  });
});
