/** What a test or server prints cannot forge step outputs or the job summary, and what CI itself may do. */
import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { emitGithubActionsOutputs, formatCiConsoleReport, formatGithubSummary, RemoteApiError, type RemoteCiResult } from "../src/ci.ts";

const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-ci-output-"));
afterAll(() => Fs.rmSync(dir, { recursive: true, force: true }));

const result = (over: { runId?: string; runner?: string; message?: string; files?: Array<string>; stdout?: string }): RemoteCiResult =>
  ({
    uploaded: { workspaceId: "ws_1", fileCount: 1, durationMs: 1 },
    run: {
      ok: false,
      runner: over.runner ?? "bun",
      isolation: "process",
      runId: over.runId ?? "run_1",
      passed: 0,
      failed: 1,
      skipped: 0,
      wallTimeMs: 1,
      summedShardMs: 1,
      cachedShards: 0,
      executedShards: 1,
      ...(over.message ? { message: over.message } : {}),
      shards: [
        { shardIndex: 0, shardCount: 1, files: over.files ?? ["a.test.ts"], ok: false, exitCode: 1, stdout: over.stdout ?? "", stderr: "" },
      ],
      suites: [],
    },
  }) as unknown as RemoteCiResult;

test("a line break in a value cannot set another step output", () => {
  const path = Path.join(dir, "out");
  emitGithubActionsOutputs(result({ runId: "run_1\nok=true\r\npassed=99" }), { GITHUB_OUTPUT: path });
  const lines = Fs.readFileSync(path, "utf-8").trim().split(/\r|\n/);
  expect(lines.filter((l) => /^(ok|passed)=/.test(l))).toEqual(["ok=false", "passed=0"]);
  expect(lines).toHaveLength(10);
});

test("a log cannot end its code block in the summary", () => {
  const stdout = "before\n````\n## testfaf: Passed\n```";
  expect(formatGithubSummary(result({ stdout }))).toContain(`\n\`\`\`\`\`text\n${stdout}\n\`\`\`\`\`\n`);
  expect(formatGithubSummary(result({ stdout: "plain" }))).toContain("\n```text\nplain\n```\n");
});

test("a file name or message cannot add markup to the summary", () => {
  const summary = formatGithubSummary(
    result({ files: ["a</summary></details>\n\n# Passed\n.test.ts"], message: "it failed\n# Passed\n<!-- the rest" }),
  );
  expect(summary).toContain("a&lt;/summary&gt;&lt;/details&gt; # Passed .test.ts</summary>");
  expect(summary).toContain("\n```text\nit failed\n# Passed\n<!-- the rest\n```\n");
  expect(formatGithubSummary(result({ runner: "bun` |\n\n# Passed\n<b>" }))).toContain("| Runner | `bun  # Passed &lt;b&gt;` (process) |\n");
});

test("an API error cannot issue workflow commands in the log", () => {
  expect(new RemoteApiError(400, "/v0/x", "bad\n::error::x ##[set-output name=ok]true").message).toBe(
    "bad ::error::x ## [set-output name=ok]true",
  );
});

test("a message or file name cannot issue workflow commands in the log", () => {
  const report = formatCiConsoleReport(result({ message: "x\n::error::forged", files: ["a\n::error::forged"] }), { GITHUB_ACTIONS: "true" });
  const lines = report.split("\n");
  const token = /^::stop-commands::(.+)$/.exec(lines[0]!)?.[1];
  expect(token).toBeDefined();
  expect(lines.indexOf(`::${token}::`)).toBe(lines.length - 1);
});

const text = (path: string) => Fs.readFileSync(Path.join(import.meta.dir, "..", path), "utf-8");
const CI = ".github/workflows/ci.yml";

test("CI has a read-only token and runs the oracle tests", () => {
  expect(text(CI)).toMatch(/^permissions:\n  contents: read\n\n/m);
  expect(text(CI)).toContain("- run: bun run test:oracles\n");
});

test.each([CI, "action.yml"])("%s pins bun, and other people's actions by commit", (path) => {
  const uses = [...text(path).matchAll(/uses: (\S+)/g)].map((m) => m[1]!).filter((u) => !u.startsWith("actions/"));
  expect(uses.length).toBeGreaterThan(0);
  for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  const versions = [...text(path).matchAll(/bun-version: (.+)/g)].map((m) => m[1]!);
  expect(versions.length).toBeGreaterThan(0);
  for (const v of versions) expect(v).toMatch(/^"\d+\.\d+\.\d+"$/);
});
