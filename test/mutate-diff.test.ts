import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-mutate-diff-"));
const web = makeWebHandler({ dataDir, maxConcurrency: 4 });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
});
const request = (path: string, body: unknown) =>
  web.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const post = async (path: string, body: unknown) => (await (await request(path, body)).json()) as any;

const before = "export const discount = (total: number) => total;\n";
const after = [
  "export const discount = (total: number) => {",
  "  if (total >= 100) return total * 0.9;",
  "  return total;",
  "};",
  "",
].join("\n");
const testFile = (body: string) =>
  `import { expect, test } from "bun:test";\nimport { discount } from "../src/price.ts";\n${body}\n`;
/** Only checks that a big order gets cheaper: the boundary and small orders go untested. */
const weakTest = testFile('test("discount", () => expect(discount(200)).toBeLessThan(200));');
const strongTest = testFile(
  [
    'test("big orders get 10% off", () => expect(discount(200)).toBe(180));',
    'test("the boundary gets it too", () => expect(discount(100)).toBe(90));',
    'test("small orders pay full price", () => expect(discount(50)).toBe(50));',
  ].join("\n"),
);

/** A workspace whose latest revision changes `src/price.ts` from `before` to `after`. */
const changedWorkspace = async (tests: string, extra: Record<string, string> = {}) => {
  const up = await post("/v0/upload_test", {
    runner: "bun",
    files: { "package.json": "{}", "src/price.ts": before, "test/price.test.ts": testFile('test("x", () => expect(discount(1)).toBe(1));') },
  });
  const mod = await post("/v0/modify_test", {
    workspaceId: up.workspaceId,
    files: { "src/price.ts": after, "test/price.test.ts": tests, ...extra },
  });
  return { workspaceId: up.workspaceId as string, base: up.revisionId as string, head: mod.revisionId as string };
};

test("a weak test leaves the boundary and the untested branch alive, reported on their hunk", async () => {
  const { workspaceId, base, head } = await changedWorkspace(weakTest);
  const res = await post("/v0/mutate_diff", { workspaceId });

  expect(res.revisionId).toBe(head);
  expect(res.againstRevisionId).toBe(base);
  expect(res.ok).toBe(true);
  expect(res.runners).toEqual(["bun"]);
  expect(res.skippedFiles).toEqual([{ file: "test/price.test.ts", reason: "test file" }]);
  expect(res.mutantsRun).toBe(res.mutantsGenerated);
  expect(res.killed + res.survived + res.timedOut).toBe(res.mutantsRun);
  expect(res.score).toBeGreaterThan(0);
  expect(res.score).toBeLessThan(1);

  // The whole file is new relative to the one-liner, so it is one hunk.
  expect(res.hunks).toHaveLength(1);
  const [hunk] = res.hunks;
  expect([hunk.file, hunk.startLine, hunk.endLine]).toEqual(["src/price.ts", 1, 4]);
  const survivors = hunk.survivors.map((m: any) => `${m.line}:${m.original}->${m.replacement}`);
  expect(survivors).toContain("2:>=->>");
  expect(survivors).toContain("2:100->101");
  expect(survivors).toContain("3:total->undefined");
  // Making big orders dearer is caught.
  expect(survivors).not.toContain("2:*->/");
  for (const m of hunk.survivors) expect(m.status).toBe("survived");
  expect(hunk.survivors.find((m: any) => m.original === ">=").mutatedLine).toBe("if (total > 100) return total * 0.9;");

  // The revision itself is untouched by the mutants that ran in its forks.
  const summary = await post("/v0/run_test", { workspaceId, revisionId: head, mode: "all" });
  expect(summary.ok).toBe(true);
});

test("minScore turns survivors into ok: false", async () => {
  const { workspaceId } = await changedWorkspace(weakTest);
  const res = await post("/v0/mutate_diff", { workspaceId, minScore: 0.95, operators: ["relational", "literal"] });
  expect(res.ok).toBe(false);
  expect(res.message).toContain("below minScore 0.95");
  expect(res.hunks[0].survivors.every((m: any) => ["relational", "literal"].includes(m.operator))).toBe(true);
});

test("tests that pin the boundary and both branches kill every mutant", async () => {
  const { workspaceId } = await changedWorkspace(strongTest);
  const res = await post("/v0/mutate_diff", { workspaceId, minScore: 1 });
  expect(res.ok).toBe(true);
  expect(res.survived).toBe(0);
  expect(res.score).toBe(1);
  expect(res.hunks[0].survivors).toEqual([]);
});

test("a mutant that loops forever times out and counts as caught", async () => {
  const up = await post("/v0/upload_test", {
    runner: "bun",
    files: {
      "package.json": "{}",
      "src/sum.ts": "export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
      "test/sum.test.ts": `import { expect, test } from "bun:test";\nimport { sum } from "../src/sum.ts";\ntest("sum", () => expect(sum([1, 2, 3])).toBe(6));\n`,
    },
  });
  await post("/v0/modify_test", {
    workspaceId: up.workspaceId,
    files: {
      "src/sum.ts": [
        "export const sum = (xs: number[]) => {",
        "  let total = 0;",
        "  for (let i = 0; i < xs.length; i++) total += xs[i]!;",
        "  return total;",
        "};",
        "",
      ].join("\n"),
    },
  });
  const res = await post("/v0/mutate_diff", { workspaceId: up.workspaceId, operators: ["arithmetic"], timeoutMs: 3000 });
  const statuses = res.hunks.flatMap((h: any) => h.survivors);
  expect(statuses).toEqual([]);
  expect(res.timedOut).toBeGreaterThanOrEqual(1);
  expect(res.score).toBe(1);
}, 30_000);

test("a failing baseline is reported, not scored", async () => {
  const { workspaceId } = await changedWorkspace(testFile('test("wrong", () => expect(discount(200)).toBe(1));'));
  const res = await post("/v0/mutate_diff", { workspaceId });
  expect(res.ok).toBe(false);
  expect(res.mutantsRun).toBe(0);
  expect(res.score).toBe(null);
  expect(res.mutantsGenerated).toBeGreaterThan(0);
  expect(res.message).toContain("unmutated revision fails its own bun suite");
});

test("a diff with no JS/TS source has nothing to mutate", async () => {
  const up = await post("/v0/upload_test", { runner: "bun", files: { "package.json": "{}", "README.md": "a\n", "src/price.ts": before } });
  await post("/v0/modify_test", { workspaceId: up.workspaceId, files: { "README.md": "b\n" } });
  const res = await post("/v0/mutate_diff", { workspaceId: up.workspaceId });
  expect(res.ok).toBe(true);
  expect(res.score).toBe(null);
  expect(res.skippedFiles).toEqual([{ file: "README.md", reason: "not JS/TS source" }]);
  expect(res.message).toContain("No mutants");
});

test("an upload revision has no diff, and the base must be an ancestor", async () => {
  const up = await post("/v0/upload_test", { runner: "bun", files: { "package.json": "{}", "src/price.ts": before } });
  expect((await request("/v0/mutate_diff", { workspaceId: up.workspaceId })).status).toBe(400);

  const a = await post("/v0/modify_test", { workspaceId: up.workspaceId, files: { "src/price.ts": after } });
  const b = await post("/v0/modify_test", { workspaceId: up.workspaceId, baseRevisionId: up.revisionId, files: { "src/x.ts": "export {};\n" } });
  const res = await request("/v0/mutate_diff", { workspaceId: up.workspaceId, revisionId: b.revisionId, againstRevisionId: a.revisionId });
  expect(res.status).toBe(400);
  expect((await request("/v0/mutate_diff", { workspaceId: up.workspaceId, maxMutants: 0 })).status).toBe(400);
  expect((await request("/v0/mutate_diff", { workspaceId: "ws_missing" })).status).toBe(404);
});

test("maxMutants samples evenly and the MCP tool returns the same report", async () => {
  const { workspaceId } = await changedWorkspace(strongTest);
  const rpc = (await (
    await request("/mcp", {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "mutate_diff", arguments: { workspaceId, maxMutants: 2 } },
    })
  ).json()) as any;
  const res = rpc.result.structuredContent;
  expect(res.mutantsRun).toBe(2);
  expect(res.mutantsGenerated).toBeGreaterThan(2);
  expect(res.hunks[0].mutants).toBe(2);
});
