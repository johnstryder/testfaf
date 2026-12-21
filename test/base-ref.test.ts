import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-baseref-data-"));
const reposDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-baseref-repos-"));
const web = makeWebHandler({ dataDir });

afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
  Fs.rmSync(reposDir, { recursive: true, force: true });
});

const post = async (path: string, body: unknown) => {
  const res = await web.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
};

const git = (cwd: string, ...args: Array<string>) => {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf-8")}`);
  }
  return proc.stdout.toString("utf-8").trim();
};

const makeGitRepo = (name: string): string => {
  const dir = Path.join(reposDir, name);
  Fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  Fs.writeFileSync(Path.join(dir, "package.json"), "{}");
  Fs.writeFileSync(
    Path.join(dir, "add.test.ts"),
    `import { expect, test } from "bun:test";\ntest("add", () => { expect(1 + 1).toBe(2); expect(2 + 2).toBe(4); });\n`,
  );
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");

  git(dir, "checkout", "-b", "feat/weaken");
  // Drop one assertion on the feature branch before upload_test is called.
  Fs.writeFileSync(
    Path.join(dir, "add.test.ts"),
    `import { expect, test } from "bun:test";\ntest("add", () => { expect(1 + 1).toBe(2); });\n`,
  );
  git(dir, "add", ".");
  git(dir, "commit", "-m", "drop assertion");
  return dir;
};

test("sourceDir upload with baseRef builds baseline from git merge-base and surfaces pre-upload test weakening", async () => {
  const repo = makeGitRepo("source-dir-repo");

  const withoutBase = await post("/v0/upload_test", { runner: "bun", sourceDir: repo });
  expect(withoutBase.status).toBe(200);
  expect(withoutBase.body.baseRevisionId).toBeUndefined();

  const withBase = await post("/v0/upload_test", { runner: "bun", sourceDir: repo, baseRef: "main" });
  expect(withBase.status).toBe(200);
  expect(withBase.body.baseRevisionId).toMatch(/^rev_/);
  expect(withBase.body.baseRevisionId).not.toBe(withBase.body.revisionId);

  const run = await post("/v0/run_test", { workspaceId: withBase.body.workspaceId, mode: "all" });
  expect(run.status).toBe(200);
  expect(run.body.ok).toBe(true);
  expect(run.body.integrity?.baseRevisionId).toBe(withBase.body.baseRevisionId);
  expect(run.body.integrity?.notes.map((n: any) => n.code)).toContain("assertions_dropped");
});

test("gitUrl upload with baseRef builds baseline from git merge-base", async () => {
  const repo = makeGitRepo("git-url-repo");
  const { status, body } = await post("/v0/upload_test", {
    runner: "bun",
    gitUrl: `file://${repo}`,
    ref: "feat/weaken",
    baseRef: "main",
  });
  expect(status).toBe(200);
  expect(body.baseRevisionId).toMatch(/^rev_/);

  const run = await post("/v0/run_test", { workspaceId: body.workspaceId, mode: "all" });
  expect(run.status).toBe(200);
  expect(run.body.integrity?.baseRevisionId).toBe(body.baseRevisionId);
  expect(run.body.integrity?.notes.map((n: any) => n.code)).toContain("assertions_dropped");
});

test("baseRef errors clearly when there is no git history or ref is unknown", async () => {
  const noGitDir = Path.join(reposDir, "no-git");
  Fs.mkdirSync(noGitDir, { recursive: true });
  Fs.writeFileSync(Path.join(noGitDir, "package.json"), "{}");
  Fs.writeFileSync(Path.join(noGitDir, "a.test.ts"), `test("a", () => {});`);

  const noGit = await post("/v0/upload_test", { runner: "bun", sourceDir: noGitDir, baseRef: "main" });
  expect(noGit.status).toBe(400);

  const inline = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "a.test.ts": `test("a", () => {});` },
    baseRef: "main",
  });
  expect(inline.status).toBe(400);

  const repo = makeGitRepo("bad-ref-repo");
  const badRef = await post("/v0/upload_test", { runner: "bun", sourceDir: repo, baseRef: "nonexistent-ref" });
  expect(badRef.status).toBe(400);

  // Also verify clear error message via MCP upload_test.
  const mcpRes = await web.handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "upload_test", arguments: { runner: "bun", sourceDir: noGitDir, baseRef: "main" } },
      }),
    }),
  );
  const mcpBody = (await mcpRes.json()) as any;
  expect(mcpBody.result.isError).toBe(true);
  expect(mcpBody.result.content[0].text).toContain("git history");
});
