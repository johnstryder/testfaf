import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";
import { cloneDirFast } from "../src/services/snapshot-store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const tempDir = () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-edits-"));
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
  const web = makeWebHandler({ dataDir: tempDir() });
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

describe("a run tests your edit", () => {
  test("Python loads the edited package, not the folder it was installed from", async () => {
    const root = tempDir();
    write(root, {
      "pyproject.toml": "",
      "src/pkg/__init__.py": "v = 1\n",
      "tests/test_a.py": "",
      ".venv/lib/python3.12/site-packages/_editable_impl_pkg.pth": `${root}/src\n`,
    });
    // Stands in for pytest: passes while the package holds 1. The .pth folder comes last, as in Python.
    const bin = tempDir();
    Fs.writeFileSync(
      Path.join(bin, "pytest"),
      `#!/bin/sh\nif grep -q "v = 1" "\${PYTHONPATH:-${root}/src}/pkg/__init__.py"; then echo "1 passed in 0.01s"; else echo "1 failed in 0.01s"; exit 1; fi\n`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    cleanups.push(() => void (process.env.PATH = path));

    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root, runner: "pytest" });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
    await post("/v0/modify_test", { workspaceId, files: { "src/pkg/__init__.py": "v = 2\n" } });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);
  });

  test("a clone never carries Python's compiled copies of the old files", () => {
    const root = tempDir();
    write(root, { "pkg/a.py": "", "pkg/__pycache__/a.pyc": "" });
    const clone = Path.join(tempDir(), "clone");
    cloneDirFast(root, clone);
    expect(Fs.readdirSync(Path.join(clone, "pkg"))).toEqual(["a.py"]);
  });

  test("an edit through a link inside the project changes the file it leads to", async () => {
    const root = tempDir();
    write(root, {
      "a.test.ts": `import { expect, test } from "bun:test"; import { v } from "./real/v"; test("t", () => expect(v).toBe(1));`,
      "real/v.ts": "export const v = 1;",
    });
    Fs.symlinkSync("real", Path.join(root, "alias"));
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
    await post("/v0/modify_test", { workspaceId, files: { "alias/v.ts": "export const v = 2;" } });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);
    expect((await post("/v0/run_test", { workspaceId, mode: "affected" })).ok).toBe(false);
    expect(Fs.readFileSync(Path.join(root, "real/v.ts"), "utf8")).toBe("export const v = 1;");
  });

  test("a package named like a heavy folder still leads to the clone", () => {
    const root = tempDir();
    write(root, { "packages/build/x.js": "" });
    Fs.mkdirSync(Path.join(root, "node_modules/@me"), { recursive: true });
    Fs.symlinkSync("../../packages/build", Path.join(root, "node_modules/@me/build"));
    const clone = Path.join(tempDir(), "clone");
    cloneDirFast(root, clone);
    // The clone's own `build` folders are links until edited, so check where the link leads.
    const link = Path.join(clone, "node_modules/@me/build");
    expect(Path.resolve(Fs.realpathSync(Path.dirname(link)), Fs.readlinkSync(link))).toBe(
      Path.join(Fs.realpathSync(clone), "packages/build"),
    );
  });

  test("links into the project from nested and pnpm node_modules lead to the clone", () => {
    const root = tempDir();
    write(root, {
      "packages/lib/x.js": "",
      "node_modules/foo/index.js": "",
      "node_modules/.pnpm/dep@1.0.0/node_modules/dep/index.js": "",
      "node_modules/plain/index.js": "",
    });
    Fs.mkdirSync(Path.join(root, "node_modules/foo/node_modules"));
    Fs.symlinkSync("../../../packages/lib", Path.join(root, "node_modules/foo/node_modules/lib"));
    Fs.mkdirSync(Path.join(root, "node_modules/.pnpm/node_modules"));
    Fs.symlinkSync("../../../packages/lib", Path.join(root, "node_modules/.pnpm/node_modules/lib"));
    Fs.symlinkSync("../dep@1.0.0/node_modules/dep", Path.join(root, "node_modules/.pnpm/node_modules/dep"));
    const clone = Path.join(tempDir(), "clone");
    cloneDirFast(root, clone);
    const lib = Path.join(Fs.realpathSync(clone), "packages/lib");
    expect(Fs.realpathSync(Path.join(clone, "node_modules/foo/node_modules/lib"))).toBe(lib);
    expect(Fs.realpathSync(Path.join(clone, "node_modules/.pnpm/node_modules/lib"))).toBe(lib);
    expect(Fs.readFileSync(Path.join(clone, "node_modules/foo/index.js"), "utf8")).toBe("");
    expect(Fs.existsSync(Path.join(clone, "node_modules/.pnpm/node_modules/dep/index.js"))).toBe(true);
    // Folders with no way back into the project stay single links.
    expect(Fs.lstatSync(Path.join(clone, "node_modules/plain")).isSymbolicLink()).toBe(true);
    expect(Fs.lstatSync(Path.join(clone, "node_modules/.pnpm/dep@1.0.0")).isSymbolicLink()).toBe(true);
  });

  test("an edit through a package link is recorded where it lands", async () => {
    const root = tempDir();
    write(root, {
      "a.test.ts": `import { expect, test } from "bun:test"; import { v } from "./packages/lib/v"; test("t", () => expect(v).toBe(1));`,
      "packages/lib/v.ts": "export const v = 1;",
    });
    Fs.mkdirSync(Path.join(root, "node_modules/@me"), { recursive: true });
    Fs.symlinkSync("../../packages/lib", Path.join(root, "node_modules/@me/lib"));
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root });
    const modified = await post("/v0/modify_test", {
      workspaceId,
      files: { "node_modules/@me/lib/v.ts": "export const v = 2;" },
    });
    expect(modified.changedFiles).toEqual(["packages/lib/v.ts"]);
    expect((await post("/v0/run_test", { workspaceId, mode: "affected" })).ok).toBe(false);
    expect(Fs.readFileSync(Path.join(root, "packages/lib/v.ts"), "utf8")).toBe("export const v = 1;");
  });

  test("Python loads the edited package installed by a setuptools editable finder", async () => {
    const root = tempDir();
    const site = ".venv/lib/python3.12/site-packages";
    write(root, {
      "pyproject.toml": "",
      "src/pkg/__init__.py": "v = 1\n",
      "tests/test_a.py": "",
      [`${site}/__editable__.pkg-1.0.pth`]: "import __editable___pkg_1_0_finder; __editable___pkg_1_0_finder.install()\n",
      [`${site}/__editable___pkg_1_0_finder.py`]: `import sys\nMAPPING: dict[str, str] = {'pkg': '${root}/src/pkg'}\n`,
    });
    const bin = tempDir();
    Fs.writeFileSync(
      Path.join(bin, "pytest"),
      `#!/bin/sh\nif grep -q "v = 1" "\${PYTHONPATH:-${root}/src}/pkg/__init__.py"; then echo "1 passed in 0.01s"; else echo "1 failed in 0.01s"; exit 1; fi\n`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    cleanups.push(() => void (process.env.PATH = path));

    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root, runner: "pytest" });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(true);
    await post("/v0/modify_test", { workspaceId, files: { "src/pkg/__init__.py": "v = 2\n" } });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);
  });

  test("a patch that deletes or renames a file records the removed path in deletedFiles", async () => {
    const root = tempDir();
    write(root, {
      "a.test.ts": `import { expect, test } from "bun:test"; test("t", () => expect(1).toBe(1));\n`,
      "obsolete.test.ts": `import { expect, test } from "bun:test"; test("old", () => expect(1).toBe(1));\n`,
      "old-name.ts": "export const value = 1;\n",
    });
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root });

    const deletePatch = [
      "diff --git a/obsolete.test.ts b/obsolete.test.ts",
      "deleted file mode 100644",
      "--- a/obsolete.test.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      `-import { expect, test } from "bun:test"; test("old", () => expect(1).toBe(1));`,
      "",
    ].join("\n");
    const afterDelete = await post("/v0/modify_test", { workspaceId, patch: deletePatch });
    expect(afterDelete.deletedFiles).toEqual(["obsolete.test.ts"]);
    expect(afterDelete.changedFiles).toContain("obsolete.test.ts");

    const renamePatch = [
      "diff --git a/old-name.ts b/new-name.ts",
      "similarity index 100%",
      "rename from old-name.ts",
      "rename to new-name.ts",
      "",
    ].join("\n");
    const afterRename = await post("/v0/modify_test", { workspaceId, patch: renamePatch });
    expect(afterRename.deletedFiles).toEqual(["old-name.ts"]);
    expect(afterRename.changedFiles).toEqual(["new-name.ts", "old-name.ts"]);
  });

  test("a file deleted by the patch and written again by files is not in deletedFiles", async () => {
    const root = tempDir();
    write(root, {
      "a.test.ts": `import { expect, test } from "bun:test"; test("t", () => expect(1).toBe(1));\n`,
      "value.ts": "export const value = 1;\n",
    });
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root });

    const patch = [
      "diff --git a/value.ts b/value.ts",
      "deleted file mode 100644",
      "--- a/value.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const value = 1;",
      "",
    ].join("\n");
    const res = await post("/v0/modify_test", {
      workspaceId,
      patch,
      files: { "value.ts": "export const value = 2;\n" },
    });
    expect(res.deletedFiles).toEqual([]);
    expect(res.changedFiles).toEqual(["value.ts"]);
  });
});
