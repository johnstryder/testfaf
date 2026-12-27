import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Http from "node:http";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type { TestfafConfigData } from "../src/config.ts";
import { makeServerLayer } from "../src/server.ts";

const cleanups: Array<() => Promise<unknown> | void> = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
});

const freePort = (): number => {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = s;
  s.stop(true);
  return port!;
};

/** A real listening server: `Host` only reaches the app the way a browser sends it over a socket. */
const serve = async (overrides: Partial<TestfafConfigData> = {}) => {
  const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-guard-"));
  const port = freePort();
  const fiber = Effect.runFork(
    Layer.launch(
      makeServerLayer({ apiToken: "", dataDir, port, host: "127.0.0.1", maxConcurrency: 2, ...overrides }),
    ) as Effect.Effect<never, unknown>,
  );
  cleanups.push(() => Fs.rmSync(dataDir, { recursive: true, force: true }));
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)));

  const send = (
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ): Promise<{ status: number; json: any }> =>
    new Promise((resolve, reject) => {
      const req = Http.request({ host: "127.0.0.1", port, method, path, agent: false,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json: any = null;
          try { json = JSON.parse(text); } catch { /* empty body */ }
          resolve({ status: res.statusCode!, json });
        });
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });

  for (let i = 0; i < 100; i++) {
    if (await send("GET", "/health").then((r) => r.status === 200, () => false)) return { send, port };
    await Bun.sleep(20);
  }
  throw new Error("server did not start");
};

const marker = Path.join(Os.tmpdir(), `testfaf-guard-ran-${process.pid}`);
cleanups.push(() => Fs.rmSync(marker, { force: true }));
const upload = {
  files: {
    "a.test.ts": `import { test } from "bun:test"; test("x", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); });`,
  },
};
const toolsList = { jsonrpc: "2.0", id: 1, method: "tools/list" };

describe("without a token", () => {
  const server = serve();

  test("a web page on another site cannot upload or run code", async () => {
    const { send } = await server;
    const evil = { origin: "http://evil.example", host: "evil.example" };
    const up = await send("POST", "/v0/upload_test", evil, upload);
    if (up.status === 200) await send("POST", "/v0/run_test", evil, { workspaceId: up.json.workspaceId });
    expect(Fs.existsSync(marker)).toBe(false);
    expect(up.status).toBe(403);
  });

  test.each([
    ["GET", "/v0/workspaces", undefined],
    ["DELETE", "/v0/workspaces/ws_x", undefined],
    ["POST", "/v0/upload_test", {}],
    ["POST", "/v0/modify_test", {}],
    ["POST", "/v0/run_test", {}],
    ["POST", "/v0/send_code_diff", {}],
    ["POST", "/v0/mutate_diff", {}],
    ["POST", "/mcp", toolsList],
  ])("%s %s refuses a foreign Origin, a sandboxed page and a rebound Host", async (method, path, body) => {
    const { send, port } = await server;
    expect((await send(method, path, { origin: "http://evil.example" }, body)).status).toBe(403);
    expect((await send(method, path, { origin: "null" }, body)).status).toBe(403);
    // DNS rebinding: evil.example now resolves to 127.0.0.1, so a GET carries no Origin at all.
    expect((await send(method, path, { host: `evil.example:${port}` }, body)).status).toBe(403);
    expect((await send(method, path, { host: "127.0.0.1.evil.example" }, body)).status).toBe(403);
  });

  test("the refusal says which setting to change", async () => {
    const { send } = await server;
    const host = await send("GET", "/v0/workspaces", { host: "ci.lan" });
    expect(host.json.error).toContain("TESTFAF_ALLOWED_HOSTS");
    const origin = await send("GET", "/v0/workspaces", { origin: "http://ci.lan" });
    expect(origin.json.error).toContain("TESTFAF_MCP_ALLOWED_ORIGINS");
  });

  test("agents, the CLI and local pages still get through", async () => {
    const { send, port } = await server;
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, "LOCALHOST", "192.168.1.20:8787"]) {
      expect((await send("GET", "/v0/workspaces", { host })).status).toBe(200);
      expect((await send("POST", "/mcp", { host }, toolsList)).status).toBe(200);
    }
    expect((await send("GET", "/v0/workspaces", { origin: "http://localhost:5173" })).status).toBe(200);
  });
});

test("TESTFAF_ALLOWED_HOSTS and TESTFAF_MCP_ALLOWED_ORIGINS open named hosts", async () => {
  const { send } = await serve({ allowedHosts: ["ci.lan", "runner:8787"], mcpAllowedOrigins: ["http://ci.lan"] });
  expect((await send("GET", "/v0/workspaces", { host: "ci.lan:8787", origin: "http://ci.lan" })).status).toBe(200);
  expect((await send("GET", "/v0/workspaces", { host: "runner:8787" })).status).toBe(200);
  expect((await send("GET", "/v0/workspaces", { host: "runner:9999" })).status).toBe(403);
  expect((await send("GET", "/v0/workspaces", { host: "evil.example" })).status).toBe(403);
  const any = await serve({ allowedHosts: ["*"] });
  expect((await any.send("GET", "/v0/workspaces", { host: "whatever.example" })).status).toBe(200);
});

test("a token-protected server works behind any hostname, and only with the token", async () => {
  const { send } = await serve({ apiToken: "s3cret" });
  const remote = { host: "testfaf.example.com", authorization: "Bearer s3cret" };
  expect((await send("GET", "/v0/workspaces", remote)).status).toBe(200);
  expect((await send("GET", "/v0/workspaces", { ...remote, origin: "https://ci.example.com" })).status).toBe(200);
  expect((await send("POST", "/mcp", remote, toolsList)).status).toBe(200);
  expect((await send("GET", "/v0/workspaces", { host: "testfaf.example.com" })).status).toBe(401);
});
