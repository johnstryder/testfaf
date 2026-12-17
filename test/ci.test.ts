import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import {
  collectWorkspaceFiles,
  emitGithubActionsOutputs,
  formatGithubAnnotations,
  formatGithubSummary,
  RemoteApiError,
  runRemoteCi,
} from "../src/ci.ts";
import { makeWebHandler } from "../src/server.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const writeFiles = (root: string, files: Record<string, string | Buffer>) => {
  for (const [rel, content] of Object.entries(files)) {
    const abs = Path.join(root, rel);
    Fs.mkdirSync(Path.dirname(abs), { recursive: true });
    Fs.writeFileSync(abs, content);
  }
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("collectWorkspaceFiles", () => {
  test("respects .gitignore in git repos and skips binary files and symlinks", () => {
    const repo = makeTempDir("testfaf-ci-git-");
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });

    writeFiles(repo, {
      ".gitignore": "ignored.ts\nsecret/\n",
      "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
      "test/math.test.ts": 'import { expect, test } from "bun:test"; test("ok", () => expect(1).toBe(1));\n',
      "ignored.ts": "export const nope = true;\n",
      "secret/key.txt": "shhh\n",
      "assets/logo.bin": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    });
    Fs.symlinkSync(Path.join(repo, "src/math.ts"), Path.join(repo, "src/link.ts"));

    const collected = collectWorkspaceFiles(repo);
    expect(Object.keys(collected.files).sort()).toEqual([
      ".gitignore",
      "src/math.ts",
      "test/math.test.ts",
    ]);
    expect(collected.skippedBinary).toBe(1);
    expect(collected.fileCount).toBe(3);
  });

  test("falls back to directory walk outside git and skips node_modules", () => {
    const dir = makeTempDir("testfaf-ci-nogit-");
    writeFiles(dir, {
      "src/app.ts": "export const x = 1;\n",
      "node_modules/pkg/index.js": "module.exports = 1;\n",
      "dist/bundle.js": "console.log(1);\n",
      "big.txt": "a".repeat(2048),
    });

    const collected = collectWorkspaceFiles(dir, { maxFileBytes: 1024 });
    expect(Object.keys(collected.files)).toEqual(["src/app.ts"]);
    expect(collected.skippedLarge).toBe(1);
  });

  test("throws a helpful error when total payload size is exceeded", () => {
    const dir = makeTempDir("testfaf-ci-limit-");
    writeFiles(dir, {
      "a.ts": "x".repeat(400),
      "b.ts": "y".repeat(400),
    });
    expect(() => collectWorkspaceFiles(dir, { maxTotalBytes: 500 })).toThrow(
      /upload payload limit/i,
    );
  });
});

describe("runRemoteCi", () => {
  test("uploads, runs sharded tests, cleans up workspace, and reuses shard cache on rerun", async () => {
    const dataDir = makeTempDir("testfaf-ci-data-");
    const projectDir = makeTempDir("testfaf-ci-proj-");
    writeFiles(projectDir, {
      "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
      "test/a.test.ts":
        'import { expect, test } from "bun:test"; import { add } from "../src/math.ts"; test("a", () => expect(add(1, 2)).toBe(3));\n',
      "test/b.test.ts":
        'import { expect, test } from "bun:test"; import { add } from "../src/math.ts"; test("b", () => expect(add(2, 3)).toBe(5));\n',
    });

    const web = makeWebHandler({ dataDir, apiToken: "secret-ci-token" });
    const mockFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      web.handler(new Request(String(input), init))) as typeof fetch;

    try {
      const first = await runRemoteCi({
        dir: projectDir,
        url: "http://testfaf.local",
        token: "secret-ci-token",
        runner: "bun",
        shards: 2,
        fetchImpl: mockFetch,
      });

      expect(first.run.ok).toBe(true);
      expect(first.run.passed).toBe(2);
      expect(first.run.failed).toBe(0);
      expect(first.run.shards.length).toBe(2);
      expect(first.cleanedUp).toBe(true);

      // Workspace was deleted after run to avoid filling tenant workspace quota.
      const checkRes = await mockFetch(
        `http://testfaf.local/v0/workspaces/${first.uploaded.workspaceId}`,
        { headers: { authorization: "Bearer secret-ci-token" } },
      );
      expect(checkRes.status).toBe(404);

      // Second run on unchanged files still hits warm shard cache.
      const second = await runRemoteCi({
        dir: projectDir,
        url: "http://testfaf.local",
        token: "secret-ci-token",
        runner: "bun",
        shards: 2,
        keepWorkspace: true,
        fetchImpl: mockFetch,
      });
      expect(second.run.ok).toBe(true);
      expect(second.run.cachedShards).toBe(2);
      expect(second.cleanedUp).toBe(false);

      const keptRes = await mockFetch(
        `http://testfaf.local/v0/workspaces/${second.uploaded.workspaceId}`,
        { headers: { authorization: "Bearer secret-ci-token" } },
      );
      expect(keptRes.status).toBe(200);
    } finally {
      await web.dispose();
    }
  });

  test("formats 401 and 402 billing gate errors clearly and handles keep-alive whitespace", async () => {
    const projectDir = makeTempDir("testfaf-ci-err-");
    writeFiles(projectDir, {
      "test/a.test.ts": 'import { expect, test } from "bun:test"; test("a", () => expect(1).toBe(1));\n',
    });

    const unpaidFetch = (async () =>
      new Response(
        JSON.stringify({
          error: "payment_required",
          message: "An active subscription is required.",
          checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
        }),
        { status: 402, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    await expect(
      runRemoteCi({ dir: projectDir, url: "http://testfaf.local", token: "k", fetchImpl: unpaidFetch }),
    ).rejects.toMatchObject({
      name: "RemoteApiError",
      status: 402,
      message: expect.stringContaining("https://checkout.stripe.com/c/pay/cs_test_123"),
    });

    // Keep-alive whitespace from hosted runner's withKeepAlive() parses cleanly.
    let call = 0;
    const whitespaceFetch = (async (input: RequestInfo | URL) => {
      call++;
      const url = String(input);
      if (url.endsWith("/v0/upload_test")) {
        return new Response(
          `   ${JSON.stringify({
            workspaceId: "ws_1",
            revisionId: "rev_1",
            name: "proj",
            snapshotHash: "abc",
            fileCount: 1,
            detected: {
              kind: "bun",
              confidence: 1,
              reason: "test",
              commandPreview: "bun test",
              supportsSharding: true,
              testFiles: ["test/a.test.ts"],
              suites: [],
            },
            durationMs: 5,
          })}`,
          { status: 200 },
        );
      }
      if (url.endsWith("/v0/run_test")) {
        return new Response(
          `      ${JSON.stringify({
            runId: "run_1",
            workspaceId: "ws_1",
            revisionId: "rev_1",
            runner: "bun",
            isolation: "cloudflare",
            mode: "all",
            ok: true,
            passed: 1,
            failed: 0,
            skipped: 0,
            totalTestsSelected: 1,
            totalTestsInRepo: 1,
            cachedShards: 0,
            executedShards: 1,
            wallTimeMs: 40,
            summedShardMs: 40,
            shards: [],
          })}`,
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ deleted: true, workspaceId: "ws_1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await runRemoteCi({
      dir: projectDir,
      url: "http://testfaf.local",
      fetchImpl: whitespaceFetch,
    });
    expect(res.run.ok).toBe(true);
    expect(call).toBe(3);
  });
});

describe("GitHub Actions outputs & CLI zero-dependency execution", () => {
  test("writes Job Summary, step outputs, and escaped annotations for failures", () => {
    const tmp = makeTempDir("testfaf-ci-gha-");
    const summaryPath = Path.join(tmp, "summary.md");
    const outputPath = Path.join(tmp, "outputs.txt");

    const failedResult = {
      uploaded: {
        workspaceId: "ws_abc",
        revisionId: "rev_1",
        name: "app",
        snapshotHash: "hash",
        fileCount: 4,
        detected: {
          kind: "bun" as const,
          confidence: 1,
          reason: "test",
          commandPreview: "bun test",
          supportsSharding: true,
          testFiles: ["test/fail.test.ts"],
          suites: [],
        },
        durationMs: 12,
      },
      run: {
        runId: "run_99",
        workspaceId: "ws_abc",
        revisionId: "rev_1",
        runner: "bun" as const,
        isolation: "cloudflare" as const,
        mode: "all" as const,
        ok: false,
        passed: 1,
        failed: 1,
        skipped: 0,
        totalTestsSelected: 1,
        totalTestsInRepo: 1,
        cachedShards: 0,
        executedShards: 1,
        wallTimeMs: 250,
        summedShardMs: 250,
        shards: [
          {
            shardIndex: 0,
            shardCount: 1,
            files: ["test/fail.test.ts"],
            ok: false,
            exitCode: 1,
            cached: false,
            cacheKey: "k",
            passed: 1,
            failed: 1,
            skipped: 0,
            durationMs: 250,
            isolation: "cloudflare" as const,
            stdout: "",
            stderr: "Expected 1 to be 2\n100% broken",
          },
        ],
      },
      cleanedUp: true,
      skippedBinary: 0,
      skippedLarge: 0,
    };

    const summary = formatGithubSummary(failedResult);
    expect(summary).toContain("## testfaf: Failed");
    expect(summary).toContain("test/fail.test.ts");
    expect(summary).toContain("Expected 1 to be 2");

    const annotations = formatGithubAnnotations(failedResult.run);
    expect(annotations).toEqual([
      "::error file=test/fail.test.ts,title=testfaf shard 1/1 failed (exit 1)::Expected 1 to be 2%0A100%25 broken",
    ]);

    emitGithubActionsOutputs(failedResult, {
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_OUTPUT: outputPath,
    });
    expect(Fs.readFileSync(summaryPath, "utf-8")).toContain("## testfaf: Failed");
    const outputs = Fs.readFileSync(outputPath, "utf-8");
    expect(outputs).toContain("ok=false\n");
    expect(outputs).toContain("failed=1\n");
    expect(outputs).toContain("run_id=run_99\n");
  });

  test("cli ci command runs without node_modules against a live HTTP server", async () => {
    const dataDir = makeTempDir("testfaf-ci-srv-");
    const projectDir = makeTempDir("testfaf-ci-cli-proj-");
    const isolatedCliDir = makeTempDir("testfaf-ci-no-deps-");

    // Copy only cli.ts, ci.ts, schema.ts with NO node_modules to verify action.yml needs no bun install.
    const repoRoot = Path.resolve(import.meta.dir, "..");
    Fs.mkdirSync(Path.join(isolatedCliDir, "src"), { recursive: true });
    Fs.copyFileSync(Path.join(repoRoot, "src/cli.ts"), Path.join(isolatedCliDir, "src/cli.ts"));
    Fs.copyFileSync(Path.join(repoRoot, "src/ci.ts"), Path.join(isolatedCliDir, "src/ci.ts"));
    Fs.copyFileSync(Path.join(repoRoot, "src/schema.ts"), Path.join(isolatedCliDir, "src/schema.ts"));

    writeFiles(projectDir, {
      "test/ok.test.ts": 'import { expect, test } from "bun:test"; test("ok", () => expect(2 + 2).toBe(4));\n',
    });

    const web = makeWebHandler({ dataDir, apiToken: "cli-token" });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => web.handler(req),
    });

    const runCli = async () => {
      const proc = Bun.spawn(
        [
          "bun",
          "run",
          Path.join(isolatedCliDir, "src/cli.ts"),
          "ci",
          projectDir,
          "--url",
          `http://127.0.0.1:${server.port}`,
          "--token",
          "cli-token",
          "--runner",
          "bun",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    };

    try {
      const pass = await runCli();
      expect(pass.stderr).toBe("");
      expect(pass.exitCode).toBe(0);
      expect(pass.stdout).toContain("[testfaf] PASS");

      // Break the test and verify non-zero exit code.
      writeFiles(projectDir, {
        "test/ok.test.ts": 'import { expect, test } from "bun:test"; test("ok", () => expect(2 + 2).toBe(5));\n',
      });
      const fail = await runCli();
      expect(fail.exitCode).toBe(1);
      expect(fail.stdout).toContain("[testfaf] FAIL");
    } finally {
      server.stop(true);
      await web.dispose();
    }
  });
});
