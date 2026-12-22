/**
 * Storybook stories that run as tests through `@storybook/addon-vitest`. They are ordinary vitest
 * files, so they belong to the `vitest` runner; only finding them is special, because the
 * Storybook config names them, not vitest's. Configs are read as text, never executed.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { stripComments } from "./integrity.ts";

/** Lets the browser load the addon from a revision's linked `node_modules`. See the file. */
export const STORYBOOK_REPORTER = Path.join(import.meta.dir, "storybook-reporter.mjs");

const VITEST_CONFIG = /(?:^|\/)(?:vite|vitest)\.(?:config|workspace|projects)(?:\.[\w-]+)?\.[cm]?[jt]s$/;
/** The addon's plugin, under its name since Storybook 9 or the one it had in 8. */
const PLUGIN = /["']@storybook\/(?:addon-vitest|experimental-addon-test)\/vitest-plugin["']/;

const LITERAL = `"[^"\\n]*"|'[^'\\n]*'|\`[^\`]*\``;
const literalsIn = (code: string): Array<string> =>
  [...code.matchAll(new RegExp(LITERAL, "g"))].map((m) => m[0].slice(1, -1));

const CONFIG_DIR = new RegExp(`\\bconfigDir\\s*:[^'"\`}]*((?:(?:${LITERAL})\\s*,?\\s*)+)`, "g");
const STORIES = new RegExp(`\\bstories["']?\\s*:\\s*\\[((?:${LITERAL}|[^\\]'"\`])*)\\]`);
const STORIES_ENTRY = new RegExp(`\\{(?:${LITERAL}|[^}'"\`])*\\}|${LITERAL}`, "g");
/** What Storybook looks for in a `{ directory }` entry without `files`. */
const DEFAULT_FILES = "**/*.stories.@(js|jsx|mjs|ts|tsx)";

const readCode = (rootDir: string, rel: string): string => {
  try {
    return stripComments(Fs.readFileSync(Path.join(rootDir, rel), "utf-8"));
  } catch {
    return "";
  }
};

/** Bun's globs take `{a,b}` for the `@(a|b)` and `(a|b)` that Storybook configs use. */
const toBunGlob = (glob: string): Bun.Glob => {
  let out = glob;
  for (let before = ""; before !== out; ) {
    before = out;
    out = out.replace(/(?<![?*+!])@?\(([^()]*)\)/g, (_, body: string) => `{${body.replaceAll("|", ",")}}`);
  }
  return new Bun.Glob(out);
};

/**
 * Storybook config folders whose stories a `vitest` started in `rootDir` runs: those of the root
 * vitest config, and of the project configs it names. Elsewhere vitest would not find the stories.
 */
export const storybookConfigDirs = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> => {
  const configs = allFiles.filter((f) => VITEST_CONFIG.test(f));
  const rootConfigs = configs.filter((f) => !f.includes("/"));
  const projects = rootConfigs
    .flatMap((f) => literalsIn(readCode(rootDir, f)))
    .map((p) => Path.posix.normalize(p).replace(/\/$/, ""))
    .filter((p) => p !== "." && !p.startsWith("!"))
    .map(toBunGlob);
  const isMain = (dir: string) => allFiles.some((f) => Path.posix.dirname(f) === dir && /(?:^|\/)main\.[cm]?[jt]sx?$/.test(f));

  const found = new Set<string>();
  for (const config of configs) {
    const code = readCode(rootDir, config);
    if (!PLUGIN.test(code)) continue;
    const base = Path.posix.dirname(config);
    if (base !== "." && !projects.some((g) => g.match(base) || g.match(config))) continue;
    const named = [...code.replace(/\$\{[^}]*\}/g, "").matchAll(CONFIG_DIR)].map((m) => Path.posix.join(...literalsIn(m[1]!)));
    // A relative `configDir` starts at the folder vitest runs in, one built from the file's own path does not.
    const dirs = named
      .map((d) => [Path.posix.join(base, d), Path.posix.normalize(d)].map((p) => p.replace(/^\/|\/$/g, "")).find(isMain))
      .filter((d) => d !== undefined);
    if (dirs.length === 0) dirs.push(...[Path.posix.join(base, ".storybook"), ".storybook"].filter(isMain).slice(0, 1));
    for (const d of dirs) found.add(d);
  }
  return [...found];
};

/** The `stories` globs of a Storybook config, or the usual ones where it computes them. */
const storyGlobs = (main: string): Array<string> => {
  const body = STORIES.exec(main)?.[1];
  const usual = [`../${DEFAULT_FILES}`];
  if (body === undefined) return usual;
  const globs: Array<string> = [];
  for (const [entry] of body.matchAll(STORIES_ENTRY)) {
    if (!entry.startsWith("{")) {
      globs.push(entry.slice(1, -1));
      continue;
    }
    const field = (name: string) => new RegExp(`\\b${name}["']?\\s*:\\s*(${LITERAL})`).exec(entry)?.[1]?.slice(1, -1);
    const directory = field("directory");
    if (directory === undefined) return usual;
    globs.push(`${directory}/${field("files") ?? DEFAULT_FILES}`);
  }
  const computed = /[^\s,]/.test(body.replace(STORIES_ENTRY, "")) || globs.some((g) => g.includes("${"));
  return computed ? usual : globs;
};

/** Every story file the project's vitest runs as tests. MDX pages hold docs, not tests. */
export const storyTestFiles = (rootDir: string, allFiles: ReadonlyArray<string>): Array<string> => {
  const found = new Set<string>();
  for (const dir of storybookConfigDirs(rootDir, allFiles)) {
    const main = allFiles.find((f) => Path.posix.dirname(f) === dir && /\/main\.[cm]?[jt]sx?$/.test(f))!;
    for (const glob of storyGlobs(readCode(rootDir, main))) {
      const matcher = toBunGlob(Path.posix.join(dir, glob));
      for (const f of allFiles) if (!f.endsWith(".mdx") && matcher.match(f)) found.add(f);
    }
  }
  return [...found].sort();
};
