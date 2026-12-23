import * as Crypto from "node:crypto";
import * as Os from "node:os";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { TestfafApi } from "./api/http-api.ts";
import { McpRoutesLive } from "./api/mcp.ts";
import {
  defaultTestfafConfig,
  isFirecrackerAvailable,
  makeTestfafConfigLayer,
  TestfafConfig,
  type TestfafConfigData,
} from "./config.ts";
import { SandboxBackendLive } from "./sandbox/backend.ts";
import { ResultCache, SqliteResultCacheLive } from "./services/cache.ts";
import { RunnerDetectorLive } from "./services/detector.ts";
import { SqliteFileDurationsLive } from "./services/durations.ts";
import { DependencyGraphLive } from "./services/graph.ts";
import {
  TestOrchestrator,
  TestOrchestratorLive,
} from "./services/orchestrator.ts";
import {
  LocalSnapshotStoreLive,
  SnapshotStore,
  TestfafDbLive,
} from "./services/snapshot-store.ts";

export const TestfafHandlersLive = HttpApiBuilder.group(
  TestfafApi,
  "Testfaf",
  (handlers) =>
    handlers
      .handle("health", () =>
        Effect.gen(function* () {
          const cfg = yield* TestfafConfig;
          const store = yield* SnapshotStore;
          const cache = yield* ResultCache;
          const [workspaceCount, cachedShardCount] = yield* Effect.all([
            store.countWorkspaces(),
            cache.count(),
          ]);
          return {
            ok: true,
            service: "testfaf",
            version: "0.1.0",
            runtime: `bun-${Bun.version}`,
            cpus: Os.cpus().length,
            defaultIsolation: cfg.defaultIsolation,
            firecrackerAvailable: isFirecrackerAvailable(cfg),
            cloudflareSandboxConfigured: Boolean(cfg.cloudflareSandboxUrl),
            authEnabled: Boolean(cfg.apiToken),
            workspaceCount,
            cachedShardCount,
          };
        }),
      )
      .handle("uploadTest", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.uploadTest(payload).pipe(
            Effect.catchTags({
              InvalidInputError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              InvalidPathError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              SnapshotStoreError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("modifyTest", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.modifyTest(payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              InvalidInputError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              InvalidPathError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              PatchApplyError: () => Effect.fail(new HttpApiError.BadRequest()),
              SnapshotStoreError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("runTest", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.runTest(payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              SandboxError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("sendCodeDiff", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.sendCodeDiff(payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              InvalidInputError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              InvalidPathError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              PatchApplyError: () => Effect.fail(new HttpApiError.BadRequest()),
              SnapshotStoreError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
              SandboxError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("mutateDiff", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.mutateDiff(payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              InvalidInputError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              SandboxError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("listWorkspaces", () =>
        Effect.gen(function* () {
          const store = yield* SnapshotStore;
          const workspaces = yield* store.listWorkspaces();
          return { workspaces };
        }),
      )
      .handle("getWorkspace", ({ params }) =>
        Effect.gen(function* () {
          const store = yield* SnapshotStore;
          return yield* store.getWorkspaceSummary(params.workspaceId).pipe(
            Effect.catchTag("WorkspaceNotFound", () =>
              Effect.fail(new HttpApiError.NotFound()),
            ),
          );
        }),
      )
      .handle("deleteWorkspace", ({ params }) =>
        Effect.gen(function* () {
          const store = yield* SnapshotStore;
          return yield* store.deleteWorkspace(params.workspaceId).pipe(
            Effect.catchTag("WorkspaceNotFound", () =>
              Effect.fail(new HttpApiError.NotFound()),
            ),
          );
        }),
      )
      .handle("listQuarantine", ({ params }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.listQuarantined(params.workspaceId).pipe(
            Effect.catchTag("WorkspaceNotFound", () =>
              Effect.fail(new HttpApiError.NotFound()),
            ),
          );
        }),
      )
      .handle("quarantineFile", ({ params, payload }) =>
        Effect.gen(function* () {
          const cfg = yield* TestfafConfig;
          const req = yield* HttpServerRequest.HttpServerRequest;
          if (!isAdminAuthorized(cfg, presentedToken(req.headers))) {
            return yield* Effect.fail(new HttpApiError.Forbidden());
          }
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.quarantineFile(params.workspaceId, payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              InvalidInputError: () => Effect.fail(new HttpApiError.BadRequest()),
            }),
          );
        }),
      )
      .handle("unquarantineFile", ({ params, payload }) =>
        Effect.gen(function* () {
          const cfg = yield* TestfafConfig;
          const req = yield* HttpServerRequest.HttpServerRequest;
          if (!isAdminAuthorized(cfg, presentedToken(req.headers))) {
            return yield* Effect.fail(new HttpApiError.Forbidden());
          }
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.unquarantineFile(params.workspaceId, payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
            }),
          );
        }),
      ),
);

const isPublicPath = (rawUrl: string): boolean => {
  const path = rawUrl.split("?")[0] ?? rawUrl;
  return path === "/health" || path === "/openapi.json";
};

/** The token from `Authorization: Bearer <t>` or `X-API-Key: <t>`; agent platforms send either. */
export const presentedToken = (headers: Readonly<Record<string, string | undefined>>): string => {
  const auth = headers.authorization ?? "";
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return (headers["x-api-key"] ?? "").trim();
};

const tokensMatch = (presented: string, expected: string): boolean => {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && Crypto.timingSafeEqual(a, b);
};

/**
 * Admin authorization (flake-quarantine D4):
 * - When `TESTFAF_ADMIN_TOKEN` is set, only requests presenting it are authorized.
 * - When only `TESTFAF_API_TOKEN` is set, admin mutations are refused so agents cannot quarantine their own red tests.
 * - When neither token is configured (local dev), admin mutations are allowed.
 */
const isAdminAuthorized = (cfg: TestfafConfigData, token: string): boolean => {
  if (cfg.adminToken) return tokensMatch(token, cfg.adminToken);
  if (cfg.apiToken) return false;
  return true;
};

const makeAuthMiddleware = (cfg: TestfafConfigData) =>
  HttpRouter.middleware(
    (httpApp) =>
      Effect.gen(function* () {
        if (!cfg.apiToken && !cfg.adminToken) return yield* httpApp;
        const req = yield* HttpServerRequest.HttpServerRequest;
        if (req.method.toUpperCase() === "OPTIONS" || isPublicPath(req.url)) {
          return yield* httpApp;
        }
        const token = presentedToken(req.headers);
        const ok =
          (Boolean(cfg.apiToken) && tokensMatch(token, cfg.apiToken)) ||
          (Boolean(cfg.adminToken) && tokensMatch(token, cfg.adminToken));
        if (!ok) {
          return HttpServerResponse.jsonUnsafe(
            {
              error:
                "Unauthorized: send TESTFAF_API_TOKEN as `Authorization: Bearer <token>` or `X-API-Key: <token>`",
            },
            { status: 401, headers: { "www-authenticate": 'Bearer realm="testfaf"' } },
          );
        }
        return yield* httpApp;
      }),
    { global: true },
  );

export const makeCoreServicesLayer = (
  overrides?: Partial<TestfafConfigData>,
) => {
  const configLayer = makeTestfafConfigLayer(overrides);
  const dbLayer = TestfafDbLive.pipe(Layer.provide(configLayer));
  const detectorLayer = RunnerDetectorLive;
  const graphLayer = DependencyGraphLive;
  const cacheLayer = SqliteResultCacheLive.pipe(Layer.provide(dbLayer));
  const durationsLayer = SqliteFileDurationsLive.pipe(Layer.provide(dbLayer));
  const sandboxLayer = SandboxBackendLive.pipe(Layer.provide(configLayer));
  const storeLayer = LocalSnapshotStoreLive.pipe(
    Layer.provide(Layer.mergeAll(configLayer, dbLayer, detectorLayer)),
  );
  const orchestratorLayer = TestOrchestratorLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        configLayer,
        storeLayer,
        detectorLayer,
        graphLayer,
        cacheLayer,
        durationsLayer,
        sandboxLayer,
      ),
    ),
  );

  return Layer.mergeAll(
    configLayer,
    dbLayer,
    detectorLayer,
    graphLayer,
    cacheLayer,
    sandboxLayer,
    storeLayer,
    orchestratorLayer,
  );
};

export const makeAppRoutesLayer = (overrides?: Partial<TestfafConfigData>) => {
  const cfg = defaultTestfafConfig(overrides);
  const core = makeCoreServicesLayer(cfg);
  const apiLayer = HttpApiBuilder.layer(TestfafApi, {
    openapiPath: "/openapi.json",
  }).pipe(Layer.provide(TestfafHandlersLive));

  return Layer.mergeAll(apiLayer, McpRoutesLive).pipe(
    HttpRouter.provideRequest(core),
    Layer.provide(makeAuthMiddleware(cfg)),
    Layer.provide(core),
  );
};

export const makeWebHandler = (overrides?: Partial<TestfafConfigData>) => {
  const cfg = defaultTestfafConfig(overrides);
  const core = makeCoreServicesLayer(cfg);
  return HttpRouter.toWebHandler(
    makeAppRoutesLayer(cfg).pipe(
      Layer.provide(Layer.mergeAll(core, BunHttpServer.layerHttpServices)),
    ),
    { disableLogger: true },
  );
};

export const makeServerLayer = (overrides?: Partial<TestfafConfigData>) => {
  const cfg = defaultTestfafConfig(overrides);
  return HttpRouter.serve(makeAppRoutesLayer(cfg)).pipe(
    Layer.provide(
      BunHttpServer.layer({
        hostname: cfg.host,
        port: cfg.port,
        idleTimeout: 120,
      }),
    ),
  );
};
