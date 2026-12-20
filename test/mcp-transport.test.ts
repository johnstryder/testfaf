import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import {
  LATEST_PROTOCOL_VERSION,
  MCP_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "../src/api/mcp-protocol.ts";
import { makeWebHandler } from "../src/server.ts";

const META = "io.modelcontextprotocol/protocolVersion";
const dirs: string[] = [];
const tempDir = () => {
  const d = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-mcp-transport-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) Fs.rmSync(d, { recursive: true, force: true });
});

type Web = ReturnType<typeof makeWebHandler>;

const post = (web: Web, body: unknown, headers: Record<string, string> = {}) =>
  web.handler(
    new Request("http://local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );

/** A 2026-07-28 request with matching headers, as a modern client sends it. */
const modern = (
  web: Web,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  headerOverrides: Record<string, string> = {},
) =>
  post(
    web,
    { jsonrpc: "2.0", id, method, params: { ...params, _meta: { [META]: LATEST_PROTOCOL_VERSION } } },
    {
      "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...headerOverrides,
    },
  );

describe("MCP Streamable HTTP, 2026-07-28 stateless", () => {
  const web = makeWebHandler({ dataDir: tempDir(), maxConcurrency: 2 });
  afterAll(() => web.dispose());

  test("server/discover lists versions, tools capability and short instructions", async () => {
    const res = await modern(web, 1, "server/discover");
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as { result: Record<string, unknown> };
    expect(result.resultType).toBe("complete");
    expect(result.supportedVersions).toEqual([...SUPPORTED_PROTOCOL_VERSIONS]);
    expect(result.capabilities).toEqual({ tools: {} });
    expect(result.instructions).toBe(MCP_INSTRUCTIONS);
    expect(MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(512);
    expect((result._meta as Record<string, unknown>)["io.modelcontextprotocol/serverInfo"]).toEqual({
      name: "testfaf",
      version: "0.1.0",
    });
  });

  test("tools/call runs a tool without any initialize handshake", async () => {
    const up = await modern(web, 2, "tools/call", {
      name: "upload_test",
      arguments: {
        files: { "t.test.ts": `import { test, expect } from "bun:test"; test("ok", () => expect(1).toBe(1));` },
      },
    });
    expect(up.status).toBe(200);
    const upBody = (await up.json()) as { result: { resultType: string; structuredContent: { workspaceId: string } } };
    expect(upBody.result.resultType).toBe("complete");

    const run = await modern(web, 3, "tools/call", {
      name: "run_test",
      arguments: { workspaceId: upBody.result.structuredContent.workspaceId },
    });
    const runBody = (await run.json()) as { result: { structuredContent: { ok: boolean; passed: number } } };
    expect(runBody.result.structuredContent).toMatchObject({ ok: true, passed: 1 });
  });

  test("missing or mismatched MCP headers are rejected with 400 / -32020", async () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["no MCP-Protocol-Version", { "mcp-protocol-version": "" }],
      ["Mcp-Method differs", { "mcp-method": "tools/call" }],
      ["Mcp-Name differs", { "mcp-name": "run_test" }],
    ];
    for (const [label, overrides] of cases) {
      const method = label === "Mcp-Name differs" ? "tools/call" : "tools/list";
      const params = method === "tools/call" ? { name: "upload_test", arguments: {} } : {};
      const res = await modern(web, 4, method, params, overrides);
      expect(res.status, label).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code, label).toBe(-32020);
    }
  });

  test("Mcp-Name accepts the =?base64?...?= encoding", async () => {
    const res = await modern(web, 5, "tools/call", { name: "nope", arguments: {} }, {
      "mcp-name": `=?base64?${Buffer.from("nope").toString("base64")}?=`,
    });
    // Headers matched, so the call reaches dispatch and fails as an unknown tool.
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32602);
  });

  test("unsupported protocol version is 400 / -32022 naming the supported versions", async () => {
    const res = await post(
      web,
      { jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: { [META]: "1900-01-01" } } },
      { "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" },
    );
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: { code: number; data: { supported: string[]; requested: string } } };
    expect(error.code).toBe(-32022);
    expect(error.data).toEqual({ supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: "1900-01-01" });
  });

  test("unknown method is 404 / -32601", async () => {
    const res = await modern(web, 7, "resources/list");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32601);
  });
});

describe("MCP Streamable HTTP, legacy 2025 clients", () => {
  const web = makeWebHandler({ dataDir: tempDir(), maxConcurrency: 2 });
  afterAll(() => web.dispose());

  test("initialize echoes a supported legacy version and never sets a session id", async () => {
    for (const asked of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
      const res = await post(web, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: "c", version: "1" } },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("mcp-session-id")).toBeNull();
      const { result } = (await res.json()) as { result: Record<string, unknown> };
      expect(result.protocolVersion).toBe(asked);
      expect(result.instructions).toBe(MCP_INSTRUCTIONS);
      expect(result.serverInfo).toEqual({ name: "testfaf", version: "0.1.0" });
      expect(result.resultType).toBeUndefined();
    }
  });

  test("initialize with an unknown version gets the newest legacy version", async () => {
    const res = await post(web, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    expect(((await res.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-11-25");
  });

  test("every notification gets 202 with no body", async () => {
    for (const method of ["notifications/initialized", "notifications/cancelled", "notifications/whatever"]) {
      const res = await post(web, { jsonrpc: "2.0", method });
      expect(res.status, method).toBe(202);
      expect(await res.text(), method).toBe("");
    }
  });

  test("ping answers an empty result", async () => {
    const res = await post(web, { jsonrpc: "2.0", id: 3, method: "ping" }, { "mcp-protocol-version": "2025-06-18" });
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  test("an unsupported MCP-Protocol-Version header is 400", async () => {
    const res = await post(web, { jsonrpc: "2.0", id: 4, method: "tools/list" }, { "mcp-protocol-version": "2099-01-01" });
    expect(res.status).toBe(400);
  });

  test("batches and garbage are rejected with 400", async () => {
    const batch = await post(web, [{ jsonrpc: "2.0", id: 5, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect(((await batch.json()) as { error: { code: number } }).error.code).toBe(-32600);

    const garbage = await web.handler(
      new Request("http://local/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" }),
    );
    expect(garbage.status).toBe(400);
    expect(((await garbage.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});

describe("MCP endpoint HTTP rules", () => {
  const web = makeWebHandler({
    dataDir: tempDir(),
    maxConcurrency: 2,
    mcpAllowedOrigins: ["https://agent.example.com"],
  });
  afterAll(() => web.dispose());

  test("GET and DELETE are 405 with Allow: POST", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await web.handler(new Request("http://local/mcp", { method }));
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow"), method).toBe("POST");
    }
  });

  test("Origin: absent, loopback and listed origins pass; others get 403", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(web, list)).status).toBe(200);
    expect((await post(web, list, { origin: "http://localhost:5173" })).status).toBe(200);
    expect((await post(web, list, { origin: "http://127.0.0.1:8787" })).status).toBe(200);
    expect((await post(web, list, { origin: "https://agent.example.com" })).status).toBe(200);
    const evil = await post(web, list, { origin: "https://evil.example.net" });
    expect(evil.status).toBe(403);
    expect(((await evil.json()) as { id: null; error: { code: number } }).id).toBeNull();
  });
});

describe("static token auth", () => {
  const web = makeWebHandler({ dataDir: tempDir(), maxConcurrency: 2, apiToken: "s3cret" });
  afterAll(() => web.dispose());
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  test("accepts Bearer (any case) and X-API-Key", async () => {
    expect((await post(web, list, { authorization: "Bearer s3cret" })).status).toBe(200);
    expect((await post(web, list, { authorization: "bearer s3cret" })).status).toBe(200);
    expect((await post(web, list, { "x-api-key": "s3cret" })).status).toBe(200);
  });

  test("rejects missing or wrong tokens with 401 and WWW-Authenticate", async () => {
    for (const headers of [{}, { authorization: "Bearer nope" }, { "x-api-key": "s3cre" }]) {
      const res = await post(web, list, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer realm="testfaf"');
    }
  });
});
