import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

// vitest matches the files on its command line as substrings: `a.test.ts` also ran `src/a.test.ts`.
const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-vitest-exact-"));
const web = makeWebHandler({ dataDir: Path.join(root, "data"), maxConcurrency: 3 });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(root, { recursive: true, force: true });
});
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

const PASS = `import { test } from "vitest";\ntest("t", () => {});\n`;
const upload = async (tests: ReadonlyArray<string>, extra: Record<string, string> = {}) => {
  const dir = Fs.mkdtempSync(Path.join(root, "p-"));
  const files = { "package.json": `{"type":"module","devDependencies":{"vitest":"*"}}`, ...Object.fromEntries(tests.map((f) => [f, PASS])), ...extra };
  for (const [rel, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), content);
  }
  // testfaf's own vitest, so the workspace needs no install.
  Fs.symlinkSync(Path.resolve(import.meta.dir, "../node_modules"), Path.join(dir, "node_modules"));
  return (await post("/v0/upload_test", { runner: "vitest", sourceDir: dir })).workspaceId as string;
};
const run = (workspaceId: string, options: Record<string, unknown> = {}) =>
  post("/v0/run_test", { workspaceId, runner: "vitest", mode: "all", shards: 3, ...options });
/** How many tests ran; every project here has one per file. */
const ran = (r: any): number => r.shards.reduce((n: number, s: any) => n + s.tests.length, 0);

const COLLIDING = ["a.test.ts", "src/a.test.ts", "src/a.test.tsx", "src/A.test.ts", "lib/src/a.test.ts"];
const PACKAGES = ["packages/p/a.test.ts", "packages/p/src/a.test.ts", "packages/q/a.test.ts", "packages/q/src/a.test.ts"];

describe("a vitest shard runs only its own files", () => {
  test.concurrent.each<[string, Array<string>, Record<string, string>]>([
    ["paths inside other paths", COLLIDING, {}],
    ["spaces and brackets", ["a b.test.ts", "x/a b.test.ts", "app/[id]/(g).test.ts", "x/app/[id]/(g).test.ts"], {}],
    ["a configured dir", ["src/a.test.ts", "src/x/a.test.ts"], { "vitest.config.ts": `export default { test: { dir: "src" } };` }],
    ["a configured root", ["app/a.test.ts", "app/x/a.test.ts"], { "vitest.config.ts": `export default { root: "app" };` }],
    [
      "projects",
      PACKAGES,
      {
        "vitest.config.ts": `export default { test: { projects: ["packages/*"] } };`,
        "packages/p/vitest.config.ts": "export default {};",
        "packages/q/vitest.config.ts": "export default {};",
      },
    ],
  ])("%s", async (_, files, extra) => {
    const r = await run(await upload(files, extra));
    expect(r.ok).toBe(true);
    expect(r.shards.length).toBeGreaterThan(1);
    expect(r.passed).toBe(files.length);
    for (const s of r.shards) expect(s.passed).toBe(s.files.length);
  }, 60_000);

  test.concurrent("a failure stays on the shard, and out of the cache entries, of its own file", async () => {
    const bad = PASS.replace("{}", `{ throw new Error("bad"); }`);
    const id = await upload(["a.test.ts", "src/a.test.ts"], { "src/a.test.ts": bad });
    const r = await run(id, { shards: 2 });
    expect(r.shards.map((s: any) => [s.files, s.ok])).toEqual([[["a.test.ts"], true], [["src/a.test.ts"], false]]);
    const again = await run(id, { shards: 2 });
    expect(again.shards.map((s: any) => [s.cached, s.ok])).toEqual([[true, true], [false, false]]);
  }, 60_000);

  test.concurrent("affected runs the selected file alone", async () => {
    const importing = (path: string) => `import "${path}";\n${PASS}`;
    const workspaceId = await upload(["a.test.ts", "src/a.test.ts"], {
      "one.ts": "export {};",
      "two.ts": "export {};",
      "a.test.ts": importing("./one"),
      "src/a.test.ts": importing("../two"),
    });
    expect((await run(workspaceId)).ok).toBe(true);
    await post("/v0/modify_test", { workspaceId, files: { "one.ts": "export const x = 1;" } });
    const r = await run(workspaceId, { mode: "affected" });
    expect(r.shards.map((s: any) => s.files)).toEqual([["a.test.ts"]]);
    expect(ran(r)).toBe(1);
  }, 60_000);

  test.concurrent("files: a named file runs alone, a folder or part of a name still matches", async () => {
    const id = await upload(COLLIDING);
    const count = async (...files: Array<string>) => ran(await run(id, { mode: "files", files, shards: 1 }));
    expect(await count("a.test.ts")).toBe(1);
    expect(await count("./src/a.test.ts")).toBe(1);
    expect(await count("lib/")).toBe(1);
    expect(await count("a.test.ts", "lib/")).toBe(2);
    expect(await count("a.test")).toBe(COLLIDING.length);
  }, 60_000);
});
