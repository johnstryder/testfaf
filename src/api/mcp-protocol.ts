/**
 * MCP over Streamable HTTP, JSON responses only, tools only.
 *
 * Serves both protocol eras on one endpoint:
 * - 2026-07-28 (stateless): every request names its revision in
 *   `params._meta["io.modelcontextprotocol/protocolVersion"]`, carries
 *   `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers that must match
 *   the body, and discovers the server with `server/discover`.
 * - 2025-03-26 / 2025-06-18 / 2025-11-25 (legacy): `initialize` negotiates a
 *   version. The server never assigns `Mcp-Session-Id` (optional in those
 *   revisions), so legacy clients are served statelessly too.
 *
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 */
import * as Effect from "effect/Effect";

export const LATEST_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const SUPPORTED_PROTOCOL_VERSIONS: ReadonlyArray<string> = [
  LATEST_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
];

export const SERVER_INFO = { name: "testfaf", version: "0.1.0" } as const;

/**
 * Codex keeps only the first 512 characters of `instructions`, so the rule that
 * matters comes first and the whole text stays under that limit.
 */
export const MCP_INSTRUCTIONS =
  "Run tests through testfaf instead of locally. Before finishing a change, call send_code_diff with your `git diff` to run every test it can affect; fix failures and repeat until green. First call upload_test once to snapshot the repo and keep its workspaceId. Use run_test with mode \"all\" for a full run, and modify_test to fork a revision without running.";

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** JSON-RPC and MCP error codes used here. */
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  HeaderMismatch: -32020,
  UnsupportedProtocolVersion: -32022,
} as const;

type JsonRpcId = string | number | null;

export interface McpReply {
  readonly status: number;
  /** Omitted for 202 Accepted (notifications) and 405. */
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/** Lower-cased request headers, as Effect's `HttpServerRequest.headers` gives them. */
export type RequestHeaders = Readonly<Record<string, string | undefined>>;

export type ToolCaller = (name: string, args: unknown) => Effect.Effect<unknown, unknown> | null;

export interface McpTool {
  readonly name: string;
}

const rpcError = (
  status: number,
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): McpReply => ({
  status,
  body: {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  },
});

const isRecord = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

/** `Mcp-Name` values outside plain ASCII arrive as `=?base64?<b64>?=`. */
export const decodeHeaderValue = (value: string): string => {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value.trim());
  if (!m) return value.trim();
  try {
    return Buffer.from(m[1]!, "base64").toString("utf8");
  } catch {
    return value.trim();
  }
};

const errorMessage = (err: unknown): string =>
  typeof err === "object" && err !== null && "message" in err
    ? String((err as { message: unknown }).message)
    : String(err);

/** Handles one POST body. Origin and auth are checked before this runs. */
export const handleMcpPost = (
  headers: RequestHeaders,
  raw: unknown,
  tools: ReadonlyArray<McpTool>,
  callTool: ToolCaller,
): Effect.Effect<McpReply> =>
  Effect.gen(function* () {
    if (raw === undefined) {
      return rpcError(400, null, ErrorCode.ParseError, "Invalid JSON-RPC payload");
    }
    if (Array.isArray(raw)) {
      return rpcError(
        400,
        null,
        ErrorCode.InvalidRequest,
        "JSON-RPC batches are not supported; send one request per POST",
      );
    }
    if (!isRecord(raw) || typeof raw.method !== "string") {
      return rpcError(400, null, ErrorCode.InvalidRequest, "Invalid JSON-RPC request");
    }

    const method = raw.method;
    const params = isRecord(raw.params) ? raw.params : {};
    const hasId = "id" in raw && raw.id !== undefined;
    const id: JsonRpcId =
      typeof raw.id === "string" || typeof raw.id === "number" ? raw.id : null;

    // Notifications never get a body, in either era.
    if (!hasId) return { status: 202 };

    const meta = isRecord(params._meta) ? params._meta : {};
    const bodyVersion = meta[META_PROTOCOL_VERSION];
    const headerVersion = headers["mcp-protocol-version"];

    const requested = typeof bodyVersion === "string" ? bodyVersion : headerVersion;
    if (requested !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
      return rpcError(400, id, ErrorCode.UnsupportedProtocolVersion, "Unsupported protocol version", {
        supported: SUPPORTED_PROTOCOL_VERSIONS,
        requested,
      });
    }

    const modern = bodyVersion === LATEST_PROTOCOL_VERSION;
    if (modern) {
      const mismatch = (what: string) =>
        rpcError(400, id, ErrorCode.HeaderMismatch, `Header mismatch: ${what}`);
      if (headerVersion !== bodyVersion) {
        return mismatch("MCP-Protocol-Version must equal params._meta protocolVersion");
      }
      if (headers["mcp-method"]?.trim() !== method) {
        return mismatch("Mcp-Method must equal the JSON-RPC method");
      }
      if (method === "tools/call") {
        const name = headers["mcp-name"];
        if (name === undefined || decodeHeaderValue(name) !== params.name) {
          return mismatch("Mcp-Name must equal params.name");
        }
      }
    }

    const ok = (result: Record<string, unknown>): McpReply => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: modern
          ? {
              resultType: "complete",
              ...result,
              _meta: { [META_SERVER_INFO]: SERVER_INFO },
            }
          : result,
      },
    });

    switch (method) {
      case "server/discover":
        return ok({
          supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          capabilities: { tools: {} },
          instructions: MCP_INSTRUCTIONS,
          ttlMs: 3_600_000,
          cacheScope: "public",
        });

      case "initialize": {
        const asked = params.protocolVersion;
        const protocolVersion =
          typeof asked === "string" &&
          (LEGACY_PROTOCOL_VERSIONS as ReadonlyArray<string>).includes(asked)
            ? asked
            : LEGACY_PROTOCOL_VERSIONS[0];
        return ok({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: MCP_INSTRUCTIONS,
        });
      }

      case "ping":
        return ok({});

      case "tools/list":
        return ok({ tools });

      case "tools/call": {
        const name = params.name;
        const call = typeof name === "string" ? callTool(name, params.arguments ?? {}) : null;
        if (!call) {
          return rpcError(200, id, ErrorCode.InvalidParams, `Unknown tool: ${String(name)}`);
        }
        return yield* call.pipe(
          Effect.map((data) =>
            ok({
              content: [{ type: "text", text: JSON.stringify(data) }],
              structuredContent: data,
            }),
          ),
          Effect.catch((err) =>
            Effect.succeed(
              ok({ isError: true, content: [{ type: "text", text: errorMessage(err) }] }),
            ),
          ),
        );
      }

      default:
        // 2026-07-28 asks for 404 so clients can tell this from a legacy HTTP+SSE
        // server; legacy clients keep the plain 200 error they always got.
        return rpcError(modern ? 404 : 200, id, ErrorCode.MethodNotFound, `Method not found: ${method}`);
    }
  });

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/**
 * Streamable HTTP servers must validate `Origin` to stop DNS-rebinding attacks.
 * Requests without one (agents, CLIs, server-to-server) are allowed; browser
 * origins must be loopback or listed in TESTFAF_MCP_ALLOWED_ORIGINS ("*" allows any).
 */
export const isOriginAllowed = (
  origin: string | undefined,
  allowed: ReadonlyArray<string>,
): boolean => {
  if (origin === undefined || origin === "") return true;
  if (allowed.includes("*")) return true;
  if (LOOPBACK_ORIGIN.test(origin)) return true;
  const normalized = origin.replace(/\/+$/, "").toLowerCase();
  return allowed.some((a) => a.replace(/\/+$/, "").toLowerCase() === normalized);
};

export const forbidden = (message: string): McpReply =>
  rpcError(403, null, ErrorCode.InvalidRequest, message);

export const forbiddenOrigin: McpReply = forbidden(
  "Origin not allowed; add it to TESTFAF_MCP_ALLOWED_ORIGINS",
);

export const methodNotAllowed: McpReply = {
  status: 405,
  headers: { allow: "POST" },
};
