import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import type { TestfafConfigData } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";
import { pathsInPatch } from "../src/services/snapshot-store.ts";

const cleanups: Array<() => Promise<unknown> | void> = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
});
const tempDir = (files: Record<string, string> = {}) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-inputs-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), text);
  }
  return dir;
};

const start = (overrides: Partial<TestfafConfigData> = {}) => {
  const dataDir = tempDir();
  const web = makeWebHandler({ dataDir, apiToken: "", maxConcurrency: 2, ...overrides });
  cleanups.push(() => web.dispose());
  const send = async (path: string, body: unknown): Promise<{ status: number; json: any }> => {
    const res = await web.handler(
      new Request(`http://local${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  return {
    upload: (body: unknown) => send("/v0/upload_test", body),
    modify: (body: unknown) => send("/v0/modify_test", body),
    run: (body: unknown) => send("/v0/run_test", body),
    tool: async (name: string, args: unknown) =>
      (await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json.result,
    dir: (r: { json: any }) => Path.join(dataDir, "workspaces", r.json.workspaceId, r.json.revisionId),
    workspaces: () => Fs.readdirSync(Path.join(dataDir, "workspaces")),
  };
};

const TESTS = { "a.test.ts": `import { test } from "bun:test"; test("x", () => {});` };
const linkPatch = (path: string, target: string) =>
  `diff --git a/${path} b/${path}\nnew file mode 120000\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${target}\n\\ No newline at end of file\n`;

const gitRepo = (files: Record<string, string>, links: Record<string, string> = {}) => {
  const dir = tempDir(files);
  for (const [path, target] of Object.entries(links)) Fs.symlinkSync(target, Path.join(dir, path));
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
  }
  return dir;
};

describe("sourceDir on a server other machines can reach", () => {
  const secret = tempDir({ ...TESTS, "id_rsa": "secret" });

  test("is refused over HTTP and MCP", async () => {
    const server = start({ host: "0.0.0.0" });
    const res = await server.upload({ sourceDir: secret });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("TESTFAF_SOURCE_ROOTS");
    const tool = await server.tool("upload_test", { sourceDir: secret });
    expect(tool.isError).toBe(true);
    expect(tool.content[0].text).toContain("TESTFAF_SOURCE_ROOTS");
    expect(server.workspaces()).toEqual([]);
  });

  test("cannot be reached as a git path instead", async () => {
    const repo = gitRepo(TESTS);
    const server = start({ host: "0.0.0.0" });
    for (const gitUrl of [repo, `file://${repo}`, `FILE://${repo}`, `file:${repo}`, Path.relative(process.cwd(), repo)]) {
      expect((await server.upload({ gitUrl })).status).toBe(400);
    }
  });

  test("cannot be reached through a folder named like a git address", async () => {
    const cwd = process.cwd();
    const dir = tempDir({ "git@host:/x": "" });
    Fs.cpSync(gitRepo(TESTS), Path.join(dir, "git@host:/repo.git"), { recursive: true });
    process.chdir(dir);
    try {
      for (const gitUrl of ["git@host:/repo.git", "git@host:/repo"]) {
        const res = await start({ host: "0.0.0.0" }).upload({ gitUrl });
        expect(res.status).toBe(400);
        expect(res.json.error).toContain("transport 'file' not allowed");
      }
    } finally {
      process.chdir(cwd);
    }
  });

  test("works inside TESTFAF_SOURCE_ROOTS, not beside it or through a link", async () => {
    const root = tempDir({ "app/a.test.ts": TESTS["a.test.ts"] });
    Fs.symlinkSync(secret, Path.join(root, "link"));
    const server = start({ host: "0.0.0.0", sourceRoots: [root] });
    expect((await server.upload({ sourceDir: Path.join(root, "app") })).status).toBe(200);
    for (const dir of [secret, Path.join(root, "link"), `${root}-other`, Path.join(root, "app/../..")]) {
      expect((await server.upload({ sourceDir: dir })).status).toBe(400);
    }
  });

  test("still works on a loopback server with no setting", async () => {
    expect((await start({ host: "127.0.0.1" }).upload({ sourceDir: secret })).status).toBe(200);
  });
});

test("gitUrl is never read as an option of git", async () => {
  const server = start();
  const template = tempDir({ "planted": "x" });
  const res = await server.upload({ gitUrl: `--template=${template}` });
  // Git now looks for a repo of that name; before, it took the option and the target as the repo.
  expect(res.status).toBe(400);
  expect(res.json.error).toContain(`'--template=${template}'`);
  const tool = await server.tool("upload_test", { gitUrl: `--template=${template}` });
  expect(tool.content[0].text).toContain(`'--template=${template}'`);
  expect((await server.tool("upload_test", { gitUrl: "ext::sh -c true" })).content[0].text).toContain("not allowed");
});

test("a cloned repo keeps its own links and loses those to the server's files", async () => {
  const outside = tempDir({ key: "secret" });
  const repo = gitRepo({ ...TESTS, "d/x": "1" }, { in: "d/x", "d/up": "../a.test.ts", abs: outside, rel: "../../etc", trick: "in/../../.." });
  const server = start();
  const res = await server.upload({ gitUrl: repo });
  expect(res.status).toBe(200);
  expect(Fs.readdirSync(server.dir(res)).sort()).toEqual(["a.test.ts", "d", "in"]);
  expect(Fs.readlinkSync(Path.join(server.dir(res), "d/up"))).toBe("../a.test.ts");
});

describe("patches", () => {
  test("cannot add a link that leads outside, which would copy host files into the workspace", async () => {
    const outside = tempDir({ key: "secret" });
    const server = start();
    const { json } = await server.upload({ files: { ...TESTS, "d/x": "1" } });
    const { workspaceId } = json;
    for (const target of [outside, "../../../..", "d/../../.."]) {
      const res = await server.modify({ workspaceId, patch: linkPatch("l", target) });
      expect([target, res.status]).toEqual([target, 400]);
      expect(res.json.error).toContain("outside the project");
    }
    // The same link under a prefix git strips and testfaf does not know.
    expect((await server.modify({ workspaceId, patch: linkPatch("l", outside).replaceAll("b/l", "w/l").replaceAll("a/l", "i/l") })).status).toBe(400);
  });

  test("cannot move a link so that it leads outside", async () => {
    const server = start();
    const up = await server.upload({ files: { ...TESTS, "d/x": "1" } });
    const { workspaceId } = up.json;
    expect((await server.modify({ workspaceId, patch: linkPatch("d/l", "..") })).status).toBe(200);
    const move = "diff --git a/d/l b/l\nsimilarity index 100%\nrename from d/l\nrename to l\n";
    expect((await server.modify({ workspaceId, patch: move })).status).toBe(400);
  });

  test("can add a link within the project", async () => {
    const server = start();
    const { json } = await server.upload({ files: { ...TESTS, "AGENTS.md": "hi" } });
    const res = await server.modify({ workspaceId: json.workspaceId, patch: linkPatch("CLAUDE.md", "AGENTS.md") });
    expect(res.status).toBe(200);
    expect(Fs.readFileSync(Path.join(server.dir(res), "CLAUDE.md"), "utf-8")).toBe("hi");
  });

  test("apply when the data folder is inside a git checkout", async () => {
    const server = start({ dataDir: Path.join(gitRepo({ "x": "" }), "data") });
    const base = await server.upload({ files: { "a.test.ts": TESTS["a.test.ts"] } });
    const { workspaceId } = base.json;
    const patch = `diff --git a/a.test.ts b/a.test.ts\n--- a/a.test.ts\n+++ b/a.test.ts\n@@ -1 +1 @@\n-${TESTS["a.test.ts"]}\n\\ No newline at end of file\n+throw new Error("broken");\n`;
    expect((await server.run({ workspaceId })).json.ok).toBe(true);
    expect((await server.modify({ workspaceId, patch })).status).toBe(200);
    expect((await server.run({ workspaceId })).json.ok).toBe(false);
    // Git lists a patch's files for the link check, and must not skip them either.
    expect((await server.modify({ workspaceId, patch: linkPatch("out", "/etc") })).json.error).toContain("outside the project");
  });

  test("names git quotes are read as the names they stand for", () => {
    expect(
      pathsInPatch('diff --git "a/t\\303\\251 \\"q\\".txt" "b/t\\303\\251 \\"q\\".txt"\n--- /dev/null\n+++ "b/t\\303\\251 \\"q\\".txt"\n'),
    ).toEqual(['té "q".txt']);
    expect(pathsInPatch('rename from "a\\tb"\nrename to b/c\n')).toEqual(["a\tb", "b/c"]);
  });
});

test("files sent along with sourceDir do not overwrite the user's own node_modules", async () => {
  const source = tempDir({ ...TESTS, "node_modules/p/i.js": "original" });
  const server = start();
  const res = await server.upload({ sourceDir: source, files: { "node_modules/p/i.js": "changed" } });
  expect(res.status).toBe(200);
  expect(Fs.readFileSync(Path.join(source, "node_modules/p/i.js"), "utf-8")).toBe("original");
  expect(Fs.readFileSync(Path.join(server.dir(res), "node_modules/p/i.js"), "utf-8")).toBe("changed");
});

test("a refused upload says why and leaves no folder behind", async () => {
  const server = start({ maxInlineFileBytes: 10 });
  for (const files of [{ "a\0b": "x" }, { "../x": "x" }, { "/etc/x": "x" }, { big: "x".repeat(11) }]) {
    const res = await server.upload({ files });
    expect(res.status).toBe(400);
    expect(res.json.error).not.toBe("");
  }
  await server.upload({ gitUrl: "/does/not/exist" });
  expect(server.workspaces()).toEqual([]);
});
