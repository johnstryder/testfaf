import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-cache-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(root, path)), { recursive: true });
    Fs.writeFileSync(Path.join(root, path), content);
  }
};
const start = () => {
  const web = makeWebHandler({ dataDir: tempDir(), maxConcurrency: 2 });
  cleanups.push(() => web.dispose());
  return async (path: string, body: unknown) =>
    (await (
      await web.handler(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    ).json()) as any;
};
const reads = (file: string, want: string) =>
  `import { expect, test } from "bun:test"; import { readFileSync } from "node:fs"; test("t", () => expect(readFileSync(import.meta.dir + "/${file}", "utf8")).toBe("${want}"));`;

describe("cached results", () => {
  test("Rust shards do not answer for each other", async () => {
    const bin = tempDir();
    // Stands in for cargo: the second half of the tests fails.
    Fs.writeFileSync(
      Path.join(bin, "cargo"),
      `#!/bin/sh\ncase "$*" in *count:2/2*) echo "Summary 1 tests run: 0 passed, 1 failed, 0 skipped"; exit 100;; esac\necho "Summary 1 tests run: 1 passed, 0 skipped"\n`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    cleanups.push(() => void (process.env.PATH = path));

    const post = start();
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "cargo-nextest",
      files: { "Cargo.toml": "[package]", "tests/a.rs": "#[test] fn a() {}", "tests/b.rs": "#[test] fn b() {}" },
    });
    const shards = async () =>
      (await post("/v0/run_test", { workspaceId, shards: 2 })).shards.map((s: any) => [s.ok, s.cached]);
    expect(await shards()).toEqual([[true, false], [false, false]]);
    // The pass is remembered; the failure runs again.
    expect(await shards()).toEqual([[true, true], [false, false]]);
  });

  test("a patch or delete in a linked folder leaves the user's own folder alone", async () => {
    const root = tempDir();
    write(root, { "a.test.ts": reads("build/deep/x.txt", "1\\n"), "build/deep/x.txt": "1\n", "build/y.txt": "y" });
    const post = start();
    const { workspaceId, revisionId } = await post("/v0/upload_test", { sourceDir: root });
    const patched = await post("/v0/modify_test", {
      workspaceId,
      patch: "diff --git a/build/deep/x.txt b/build/deep/x.txt\n--- a/build/deep/x.txt\n+++ b/build/deep/x.txt\n@@ -1 +1 @@\n-1\n+2\n",
    });
    expect(patched.changedFiles).toEqual(["build/deep/x.txt"]);
    await post("/v0/modify_test", { workspaceId, deletePaths: ["build/y.txt"] });

    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);
    expect((await post("/v0/run_test", { workspaceId, revisionId })).ok).toBe(true);
    expect(Fs.readFileSync(Path.join(root, "build/deep/x.txt"), "utf8")).toBe("1\n");
    expect(Fs.existsSync(Path.join(root, "build/y.txt"))).toBe(true);
  });

  test("caches that tools write into node_modules do not force a rerun", async () => {
    const root = tempDir();
    write(root, { "a.test.ts": reads("x.txt", "1"), "x.txt": "1", "node_modules/dep/index.js": "" });
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root });
    await post("/v0/run_test", { workspaceId });
    write(root, { "node_modules/.vite/results.json": "{}" });
    expect((await post("/v0/run_test", { workspaceId })).executedShards).toBe(0);
    write(root, { "node_modules/dep/index.js": "changed" });
    expect((await post("/v0/run_test", { workspaceId })).executedShards).toBe(1);
  });
});
