/** Starts the real testfaf server for an oracle file, and stops it afterwards. */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll } from "vitest";

export const useServer = () => {
  let server: ChildProcess;
  let base: string;
  let dataDir: string;
  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "testfaf-oracle-"));
    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => done(port));
      });
    });
    base = `http://127.0.0.1:${port}`;
    const cli = resolve(import.meta.dirname, "../src/cli.ts");
    server = spawn("bun", ["run", cli, "serve", "--port", String(port), "--data-dir", dataDir], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("testfaf server did not start");
  }, 20_000);
  afterAll(() => {
    server.kill();
    rmSync(dataDir, { recursive: true, force: true });
  });

  return {
    post: async (path: string, body: unknown) => {
      const res = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
      return (await res.json()) as Record<string, unknown>;
    },
    remove: (workspaceId: unknown) => fetch(`${base}/v0/workspaces/${String(workspaceId)}`, { method: "DELETE" }),
  };
};
