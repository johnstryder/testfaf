import { afterAll, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-scratch-"));
const web = makeWebHandler({ dataDir });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(dataDir, { recursive: true, force: true });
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

test("a test that leaves a read-only folder in TMPDIR still gets its result", async () => {
  // Like a test that copies a read-only tree (a Nix store, say) into its temp folder.
  const leavesReadOnly = `import { expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Path from "node:path";
test("copies a read-only tree", () => {
  const dir = Path.join(process.env.TMPDIR!, "store", "assets");
  Fs.mkdirSync(dir, { recursive: true });
  Fs.writeFileSync(Path.join(dir, "index.html"), "x");
  Fs.chmodSync(dir, 0o555);
  Fs.chmodSync(Path.dirname(dir), 0o555);
  expect(1).toBe(1);
});
`;
  const up = await post("/v0/upload_test", {
    files: { "bun.lock": "", "package.json": "{}", "store.test.ts": leavesReadOnly },
  });
  expect(up.status).toBe(200);

  const run = await post("/v0/run_test", { workspaceId: up.body.workspaceId, noCache: true });
  expect(run.status).toBe(200);
  expect([run.body.ok, run.body.passed]).toEqual([true, 1]);

  const shardsDir = Path.join(dataDir, "shards");
  const left = Fs.existsSync(shardsDir) ? Fs.readdirSync(shardsDir) : [];
  expect(left).toEqual([]);
});
