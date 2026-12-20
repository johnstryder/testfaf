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
import { TestfafConfig } from "../config.ts";
import { TestOrchestrator } from "../services/orchestrator.ts";
import {
  forbiddenOrigin,
  handleMcpPost,
  isOriginAllowed,
  type McpReply,
  methodNotAllowed,
} from "./mcp-protocol.ts";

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
      "Apply file updates, deletions, or a unified git diff onto a workspace snapshot without mutating its parent. `integrity.notes[]`, when present, flags edits that may weaken tests (skipped, deleted or loosened tests; a failure turned green by editing only tests); it never changes `ok`.",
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
      "Run tests in parallel shards with content-addressed caching and optional affected-test selection. Every failing shard has `flakeStatus` (`failed`, `flaky` or `timeout`) and `attempts`: testfaf already reruns doubtful reds, so do not rerun to get green. `integrity.notes[]`, when present, flags edits that may weaken tests (skipped, deleted or loosened tests; a failure turned green by editing only tests); it never changes `ok`.",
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
      "Apply a unified git diff (app code and/or tests) onto a new workspace revision, then run the tests it can affect, in one call. Returns the new revisionId and the run result. `integrity.notes[]`, when present, flags edits that may weaken tests (skipped, deleted or loosened tests; a failure turned green by editing only tests); it never changes `ok`.",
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

const decodeUpload = Schema.decodeUnknownEffect(UploadTestRequest);
const decodeModify = Schema.decodeUnknownEffect(ModifyTestRequest);
const decodeRun = Schema.decodeUnknownEffect(RunTestRequest);
const decodeSendDiff = Schema.decodeUnknownEffect(SendCodeDiffRequest);

const toResponse = (reply: McpReply) =>
  reply.body === undefined
    ? HttpServerResponse.empty({ status: reply.status, headers: reply.headers })
    : HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status, headers: reply.headers });

export const McpRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const orchestrator = yield* TestOrchestrator;
    const cfg = yield* TestfafConfig;

    const dispatchTool = (
      toolName: string,
      args: unknown,
    ): Effect.Effect<unknown, unknown> | null => {
      switch (toolName) {
        case "upload_test":
          return decodeUpload(args).pipe(Effect.flatMap((p) => orchestrator.uploadTest(p)));
        case "modify_test":
          return decodeModify(args).pipe(Effect.flatMap((p) => orchestrator.modifyTest(p)));
        case "run_test":
          return decodeRun(args).pipe(Effect.flatMap((p) => orchestrator.runTest(p)));
        case "send_code_diff":
          return decodeSendDiff(args).pipe(Effect.flatMap((p) => orchestrator.sendCodeDiff(p)));
        default:
          return null;
      }
    };

    yield* router.add(
      "POST",
      "/mcp",
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        if (!isOriginAllowed(req.headers.origin, cfg.mcpAllowedOrigins)) {
          return toResponse(forbiddenOrigin);
        }
        const raw: unknown = yield* req.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        return toResponse(yield* handleMcpPost(req.headers, raw, MCP_TOOLS, dispatchTool));
      }),
    );

    // No server-initiated stream and no sessions: GET and DELETE get 405.
    for (const method of ["GET", "DELETE"] as const) {
      yield* router.add(method, "/mcp", Effect.succeed(toResponse(methodNotAllowed)));
    }
  }),
);
