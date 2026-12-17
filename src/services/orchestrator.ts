import * as Crypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestfafConfig } from "../config.ts";
import type {
  InvalidInputError,
  InvalidPathError,
  PatchApplyError,
  RevisionNotFound,
  SandboxError,
  SnapshotStoreError,
  WorkspaceNotFound,
} from "../errors.ts";
import { SandboxBackend } from "../sandbox/backend.ts";
import type {
  IsolationMode,
  ModifyTestRequest,
  ModifyTestResponse,
  RunMode,
  RunTestRequest,
  RunTestResponse,
  ShardResult,
  UploadTestRequest,
  UploadTestResponse,
} from "../schema.ts";
import { ResultCache } from "./cache.ts";
import { matchedNoTests, RunnerDetector } from "./detector.ts";
import { linkedFingerprint } from "./fingerprint.ts";
import { DependencyGraph } from "./graph.ts";
import { SnapshotStore } from "./snapshot-store.ts";

export interface TestOrchestratorService {
  readonly uploadTest: (
    req: UploadTestRequest,
  ) => Effect.Effect<
    UploadTestResponse,
    InvalidInputError | InvalidPathError | SnapshotStoreError
  >;

  readonly modifyTest: (
    req: ModifyTestRequest,
  ) => Effect.Effect<
    ModifyTestResponse,
    | WorkspaceNotFound
    | RevisionNotFound
    | InvalidInputError
    | InvalidPathError
    | PatchApplyError
    | SnapshotStoreError
  >;

  readonly runTest: (
    req: RunTestRequest,
  ) => Effect.Effect<
    RunTestResponse,
    WorkspaceNotFound | RevisionNotFound | SandboxError
  >;
}

export class TestOrchestrator extends Context.Service<
  TestOrchestrator,
  TestOrchestratorService
>()("TestOrchestrator") {}

/** Longest a hosted shard may run. */
const MAX_HOSTED_TIMEOUT_MS = 10 * 60 * 1000;

const partitionIntoShards = (
  items: ReadonlyArray<string>,
  requestedShards: number,
): Array<Array<string>> => {
  if (items.length === 0) return [];
  const count = Math.max(1, Math.min(requestedShards, items.length));
  const buckets: Array<Array<string>> = Array.from({ length: count }, () => []);
  items.forEach((item, idx) => {
    buckets[idx % count]!.push(item);
  });
  return buckets.filter((b) => b.length > 0);
};

export const TestOrchestratorLive = Layer.effect(
  TestOrchestrator,
  Effect.gen(function* () {
    const cfg = yield* TestfafConfig;
    const store = yield* SnapshotStore;
    const detector = yield* RunnerDetector;
    const graph = yield* DependencyGraph;
    const cache = yield* ResultCache;
    const sandbox = yield* SandboxBackend;

    return {
      uploadTest: (req) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const created = yield* store.createWorkspace({
            ...(req.name !== undefined ? { name: req.name } : {}),
            ...(req.files !== undefined ? { files: req.files } : {}),
            ...(req.sourceDir !== undefined ? { sourceDir: req.sourceDir } : {}),
            ...(req.gitUrl !== undefined ? { gitUrl: req.gitUrl } : {}),
            ...(req.ref !== undefined ? { ref: req.ref } : {}),
            ...(req.runner !== undefined ? { runnerOverride: req.runner } : {}),
          });

          return {
            workspaceId: created.workspaceId,
            revisionId: created.revision.revisionId,
            name: created.name,
            snapshotHash: created.revision.snapshotHash,
            fileCount: created.fileCount,
            detected: created.revision.detected,
            durationMs: Math.round(performance.now() - startedAt),
          };
        }),

      modifyTest: (req) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const modified = yield* store.modifyWorkspace({
            workspaceId: req.workspaceId,
            ...(req.baseRevisionId !== undefined
              ? { baseRevisionId: req.baseRevisionId }
              : {}),
            ...(req.files !== undefined ? { files: req.files } : {}),
            ...(req.deletePaths !== undefined
              ? { deletePaths: req.deletePaths }
              : {}),
            ...(req.patch !== undefined ? { patch: req.patch } : {}),
            ...(req.runner !== undefined ? { runnerOverride: req.runner } : {}),
          });

          return {
            workspaceId: req.workspaceId,
            revisionId: modified.revision.revisionId,
            parentRevisionId: modified.parentRevisionId,
            snapshotHash: modified.revision.snapshotHash,
            changedFiles: modified.changedFiles,
            deletedFiles: modified.deletedFiles,
            detected: modified.revision.detected,
            durationMs: Math.round(performance.now() - startedAt),
          };
        }),

      runTest: (req) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const runId = `run_${Crypto.randomBytes(6).toString("hex")}`;
          const rev = yield* store.getRevision(req.workspaceId, req.revisionId);

          const detected =
            req.runner && req.runner !== rev.detected.kind
              ? yield* detector.detect(rev.rootDir, req.runner)
              : rev.detected;

          const runner = detected.kind;
          const isolation: IsolationMode = cfg.tenant
            ? "cloudflare"
            : (req.isolation ?? cfg.defaultIsolation);
          const mode: RunMode = req.mode ?? "all";
          const requestedTimeoutMs = req.timeoutMs ?? cfg.defaultTimeoutMs;
          const timeoutMs = cfg.tenant
            ? Math.max(1000, Math.min(requestedTimeoutMs, MAX_HOSTED_TIMEOUT_MS))
            : requestedTimeoutMs;
          const allTests = detected.testFiles;

          let selectedTests: Array<string>;
          /** Every test passed before, and this run covers all that could have changed since. */
          let provenBefore = false;
          if (mode === "files") {
            selectedTests = req.files ? [...req.files] : [];
          } else if (mode === "affected") {
            const changedFiles = yield* store.changesSinceGreen(rev);
            provenBefore = changedFiles !== null && allTests.length > 0;
            selectedTests = changedFiles
              ? (yield* graph.selectAffectedTests({
                  rootDir: rev.rootDir,
                  runner,
                  allTests,
                  changedFiles,
                })).selected
              : [...allTests];
          } else {
            selectedTests = [...allTests];
          }

          // Only a run of the workspace's own tests, unfiltered, proves a revision green.
          const provesGreen =
            mode !== "files" && req.filter === undefined && runner === rev.detected.kind;

          if (selectedTests.length === 0) {
            // Nothing needed to run, so what was proven before still holds.
            if (provenBefore && provesGreen) yield* store.markGreen(rev);
            return {
              runId,
              workspaceId: rev.workspaceId,
              revisionId: rev.revisionId,
              runner,
              isolation,
              mode,
              ok: provenBefore,
              ...(provenBefore
                ? {}
                : {
                    message:
                      mode === "files"
                        ? "No tests ran: the list of files is empty."
                        : `No tests ran: found no test files for ${runner}.`,
                  }),
              passed: 0,
              failed: 0,
              skipped: 0,
              totalTestsSelected: 0,
              totalTestsInRepo: allTests.length,
              cachedShards: 0,
              executedShards: 0,
              wallTimeMs: Math.round(performance.now() - startedAt),
              summedShardMs: 0,
              shards: [],
            };
          }

          const desiredShards = detected.supportsSharding
            ? Math.max(
                1,
                Math.min(
                  req.shards ?? cfg.maxConcurrency,
                  cfg.maxConcurrency,
                  selectedTests.length,
                ),
              )
            : 1;

          // nextest splits the tests itself, so every shard gets the same files.
          const splitsItself = runner === "cargo-nextest";
          const buckets =
            splitsItself
              ? Array.from({ length: desiredShards }, () => selectedTests)
              : partitionIntoShards(selectedTests, desiredShards);

          // Hosted projects never contain links.
          const linked = cfg.tenant ? "" : linkedFingerprint(rev.rootDir);

          const shardResults = yield* Effect.forEach(
            buckets,
            (shardFiles, shardIndex) =>
              Effect.gen(function* () {
                const cacheKey = cache.computeKey({
                  snapshotHash: rev.snapshotHash,
                  linked,
                  runner,
                  files: shardFiles,
                  ...(req.filter !== undefined ? { filter: req.filter } : {}),
                  isolation,
                  ...(splitsItself ? { partition: `${shardIndex + 1}/${buckets.length}` } : {}),
                });

                if (!req.noCache) {
                  const hit = yield* cache.get(cacheKey);
                  if (hit) {
                    return {
                      ...hit,
                      shardIndex,
                      shardCount: buckets.length,
                      cached: true,
                      durationMs: 0,
                    } satisfies ShardResult;
                  }
                }

                const { cmd, env } = detector.buildShardCommand({
                  rootDir: rev.rootDir,
                  runner,
                  files: shardFiles,
                  ...(req.filter !== undefined ? { filter: req.filter } : {}),
                  shardIndex,
                  shardCount: buckets.length,
                  allFiles: mode !== "files",
                  jobs: Math.min(req.shards ?? cfg.maxConcurrency, cfg.maxConcurrency),
                });

                const exec = yield* sandbox.execute({
                  rootDir: rev.rootDir,
                  cmd,
                  env,
                  isolation,
                  timeoutMs,
                  shardFiles,
                  shardIndex,
                  runner,
                });

                const noMatch = matchedNoTests(runner, `${exec.stdout}\n${exec.stderr}`, exec.exitCode);
                const counts = noMatch
                  ? { passed: 0, failed: 0, skipped: 0 }
                  : detector.parseOutput(runner, exec.stdout, exec.stderr, exec.exitCode);

                const result: ShardResult = {
                  shardIndex,
                  shardCount: buckets.length,
                  files: shardFiles,
                  ok: exec.exitCode === 0 || noMatch,
                  exitCode: exec.exitCode,
                  cached: false,
                  cacheKey,
                  passed: counts.passed,
                  failed: counts.failed,
                  skipped: counts.skipped,
                  durationMs: exec.durationMs,
                  isolation,
                  stdout: exec.stdout,
                  stderr: exec.stderr,
                };

                // Only passes are remembered, so a flaky failure can clear on the next run.
                if (result.ok && !req.noCache && !exec.timedOut && !exec.infraError) {
                  yield* cache.put(cacheKey, result);
                }

                return result;
              }),
            { concurrency: desiredShards },
          );

          const passed = shardResults.reduce((a, s) => a + s.passed, 0);
          const failed = shardResults.reduce((a, s) => a + s.failed, 0);
          const skipped = shardResults.reduce((a, s) => a + s.skipped, 0);
          const cachedShards = shardResults.filter((s) => s.cached).length;
          const executedShards = shardResults.length - cachedShards;
          const summedShardMs = shardResults.reduce(
            (a, s) => a + s.durationMs,
            0,
          );
          // Skipped tests did not run. After an earlier green run, a part may hold only those.
          const noneRan =
            shardResults.every((s) => s.ok) &&
            passed + failed === 0 &&
            !(provenBefore && selectedTests.length < allTests.length);
          const ok = shardResults.every((s) => s.ok) && !noneRan;
          if (ok && provesGreen) yield* store.markGreen(rev);

          return {
            runId,
            workspaceId: rev.workspaceId,
            revisionId: rev.revisionId,
            runner,
            isolation,
            mode,
            ok,
            ...(noneRan
              ? {
                  message:
                    skipped > 0 && req.filter === undefined
                      ? "No tests ran: every test was skipped."
                      : req.filter !== undefined
                        ? `No tests ran: no test matches the filter "${req.filter}".`
                        : "No tests ran: the test files contain no tests.",
                }
              : {}),
            passed,
            failed,
            skipped,
            totalTestsSelected: selectedTests.length,
            totalTestsInRepo: allTests.length,
            cachedShards,
            executedShards,
            wallTimeMs: Math.round(performance.now() - startedAt),
            summedShardMs,
            shards: shardResults,
          };
        }),
    };
  }),
);
