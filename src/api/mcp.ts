import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import {
  ModifyTestRequest,
  RunTestRequest,
  SendCodeDiffRequest,
  UploadTestRequest,
} from "../schema.ts";
import { TestOrchestrator } from "../services/orchestrator.ts";

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: "upload_test",
    description:
      "Snapshot a repo or inline files, auto-detect the best test runner, and discover all test files.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        files: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Map of relative file paths to file contents",
        },
        sourceDir: {
          type: "string",
          description: "Local directory path to snapshot",
        },
        gitUrl: { type: "string", description: "Git URL to shallow-clone" },
        repo: {
          type: "string",
          description:
            "Stable project identity across uploads (e.g. `acme/app`). Keys per-file durations for shard balancing; defaults to the normalized gitUrl, else the name.",
        },
        ref: { type: "string", description: "Optional git ref/branch" },
        runner: {
          type: "string",
          enum: [
            "bun",
            "vitest",
            "playwright",
            "jest",
            "node-test",
            "pytest",
            "cargo-nextest",
            "cargo-test",
            "go-test",
            "gradle",
            "maven",
            "ctest",
            "gtest",
            "zig-test",
            "dotnet-test",
            "rspec",
            "phpunit",
          ],
        },
      },
    },
  },
  {
    name: "modify_test",
    description:
      "Apply file updates, deletions, or a unified git diff onto a workspace snapshot without mutating its parent.",
    inputSchema: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string" },
        baseRevisionId: { type: "string" },
        files: {
          type: "object",
          additionalProperties: { type: "string" },
        },
        deletePaths: { type: "array", items: { type: "string" } },
        patch: { type: "string", description: "Unified git diff" },
        runner: { type: "string" },
      },
    },
  },
  {
    name: "run_test",
    description:
      "Run tests in parallel shards with content-addressed caching and optional affected-test selection.",
    inputSchema: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string" },
        revisionId: { type: "string" },
        mode: { type: "string", enum: ["all", "affected", "files"] },
        files: { type: "array", items: { type: "string" } },
        filter: { type: "string" },
        shards: { type: "number" },
        runner: { type: "string" },
        isolation: {
          type: "string",
          enum: ["process", "namespace", "firecracker", "cloudflare"],
        },
        noCache: { type: "boolean" },
        timeoutMs: { type: "number" },
        externalRef: {
          type: "string",
          description:
            "Version of the app outside the workspace that boundary tests (E2E, live-server) reach, e.g. its commit SHA. Their passes are cached only under it; without it they are never reused.",
        },
      },
    },
  },
  {
    name: "send_code_diff",
    description:
      "Apply a unified git diff (app code and/or tests) onto a new workspace revision, then run the tests it can affect, in one call. Returns the new revisionId and the run result.",
    inputSchema: {
      type: "object",
      required: ["workspaceId", "diff"],
      properties: {
        workspaceId: { type: "string" },
        diff: { type: "string", description: "Unified git diff, as from `git diff`" },
        baseRevisionId: {
          type: "string",
          description: "Revision to apply the diff onto (defaults to the latest)",
        },
        mode: {
          type: "string",
          enum: ["affected", "all"],
          description:
            "`affected` (default): every test the change can break; `all`: the full suite",
        },
        filter: { type: "string" },
        shards: { type: "number" },
        runner: { type: "string" },
        isolation: {
          type: "string",
          enum: ["process", "namespace", "firecracker", "cloudflare"],
        },
        noCache: { type: "boolean" },
        timeoutMs: { type: "number" },
        externalRef: {
          type: "string",
          description:
            "Version of the app outside the workspace that boundary tests (E2E, live-server) reach, e.g. its commit SHA. Their passes are cached only under it; without it they are never reused.",
        },
      },
    },
  },
] as const;

const jsonRpcOk = (id: string | number | null | undefined, result: unknown) =>
  HttpServerResponse.jsonUnsafe({
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  });

const jsonRpcErr = (
  id: string | number | null | undefined,
  code: number,
  message: string,
) =>
  HttpServerResponse.jsonUnsafe({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });

const decodeUpload = Schema.decodeUnknownEffect(UploadTestRequest);
const decodeModify = Schema.decodeUnknownEffect(ModifyTestRequest);
const decodeRun = Schema.decodeUnknownEffect(RunTestRequest);
const decodeSendDiff = Schema.decodeUnknownEffect(SendCodeDiffRequest);

export const McpRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const orchestrator = yield* TestOrchestrator;

    const dispatchTool = (
      toolName: unknown,
      args: unknown,
    ): Effect.Effect<unknown, unknown> | null => {
      if (toolName === "upload_test") {
        return decodeUpload(args).pipe(
          Effect.flatMap((p) => orchestrator.uploadTest(p)),
        );
      }
      if (toolName === "modify_test") {
        return decodeModify(args).pipe(
          Effect.flatMap((p) => orchestrator.modifyTest(p)),
        );
      }
      if (toolName === "run_test") {
        return decodeRun(args).pipe(
          Effect.flatMap((p) => orchestrator.runTest(p)),
        );
      }
      if (toolName === "send_code_diff") {
        return decodeSendDiff(args).pipe(
          Effect.flatMap((p) => orchestrator.sendCodeDiff(p)),
        );
      }
      return null;
    };

    yield* router.add(
      "POST",
      "/mcp",
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const raw = yield* req.json.pipe(Effect.catch(() => Effect.succeed(null)));
        if (!raw || typeof raw !== "object") {
          return jsonRpcErr(null, -32700, "Invalid JSON-RPC payload");
        }
        const rpc = raw as JsonRpcRequest;

        if (rpc.method === "initialize") {
          return jsonRpcOk(rpc.id, {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "testfaf", version: "0.1.0" },
          });
        }

        if (rpc.method === "notifications/initialized") {
          return HttpServerResponse.empty({ status: 202 });
        }

        if (rpc.method === "tools/list") {
          return jsonRpcOk(rpc.id, { tools: MCP_TOOLS });
        }

        if (rpc.method === "tools/call") {
          const toolName = rpc.params?.name;
          const args = rpc.params?.arguments ?? {};
          const callEffect = dispatchTool(toolName, args);

          if (!callEffect) {
            return jsonRpcErr(
              rpc.id,
              -32601,
              `Unknown tool: ${String(toolName)}`,
            );
          }

          return yield* callEffect.pipe(
            Effect.map((data) =>
              jsonRpcOk(rpc.id, {
                content: [{ type: "text", text: JSON.stringify(data) }],
                structuredContent: data,
              }),
            ),
            Effect.catch((err) =>
              Effect.succeed(
                jsonRpcOk(rpc.id, {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text:
                        typeof err === "object" && err !== null && "message" in err
                          ? String((err as { message: unknown }).message)
                          : String(err),
                    },
                  ],
                }),
              ),
            ),
          );
        }

        return jsonRpcErr(
          rpc.id,
          -32601,
          `Method not found: ${String(rpc.method)}`,
        );
      }),
    );
  }),
);
