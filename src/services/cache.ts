import * as Crypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { IsolationMode, RunnerKind, ShardResult } from "../schema.ts";
import { TestfafDb } from "./snapshot-store.ts";

export interface ResultCacheService {
  readonly computeKey: (opts: {
    readonly snapshotHash: string;
    /** State of installed packages and other linked folders; see `linkedFingerprint`. */
    readonly linked: string;
    readonly runner: RunnerKind;
    readonly files: ReadonlyArray<string>;
    readonly filter?: string;
    readonly isolation: IsolationMode;
    /** False when `files` is only a part the caller picked; some runners then run less. */
    readonly allFiles: boolean;
    /** Which part this shard runs, when every shard is given the same files. */
    readonly partition?: string;
    /** Version of what the shard's boundary tests reach outside the workspace. */
    readonly externalRef?: string;
    /** Remote container image / runtime identity when shard execution depends on it. */
    readonly backendImage?: string;
  }) => string;
  readonly get: (cacheKey: string) => Effect.Effect<ShardResult | null>;
  readonly put: (cacheKey: string, result: ShardResult) => Effect.Effect<void>;
  readonly count: () => Effect.Effect<number>;
}

export class ResultCache extends Context.Service<
  ResultCache,
  ResultCacheService
>()("ResultCache") {}

/**
 * Raised for a runner whose earlier passes can't be trusted, so none of them is reused.
 * phpunit 1, pest 1: before PHPUnit 10.4 and Pest 2.21, only a shard's first file had run.
 * rstest 1: the `test` script's flags (`-c`, `--include`, ...) were not passed on.
 * rstest 2: nor were those of scripts it runs through npm-run-all.
 */
const RUNNER_REVISION: Partial<Record<RunnerKind, number>> = { phpunit: 1, pest: 1, rstest: 2 };

export const SqliteResultCacheLive = Layer.effect(
  ResultCache,
  Effect.gen(function* () {
    const db = yield* TestfafDb;

    return {
      computeKey: ({ snapshotHash, linked, runner, files, filter, isolation, allFiles, partition, externalRef, backendImage }) => {
        const hasher = Crypto.createHash("sha256");
        hasher.update(
          JSON.stringify({
            v: 4,
            snapshotHash,
            linked,
            runner,
            // Left out when undefined, so other runners keep their keys.
            runnerRevision: RUNNER_REVISION[runner],
            files: [...files].sort(),
            filter: filter ?? "",
            isolation,
            allFiles,
            partition: partition ?? "",
            ...(externalRef !== undefined ? { externalRef } : {}),
            ...(backendImage !== undefined ? { backendImage } : {}),
          }),
        );
        return hasher.digest("hex");
      },

      get: (cacheKey) =>
        Effect.sync(() => {
          const row = db
            .query("SELECT result_json FROM shard_cache WHERE cache_key = ?1")
            .get(cacheKey) as { result_json: string } | null;
          if (!row) return null;
          return JSON.parse(row.result_json) as ShardResult;
        }),

      put: (cacheKey, result) =>
        Effect.sync(() => {
          db.query(
            `INSERT OR REPLACE INTO shard_cache (cache_key, result_json, created_at)
             VALUES (?1, ?2, ?3)`,
          ).run(cacheKey, JSON.stringify(result), new Date().toISOString());
        }),

      count: () =>
        Effect.sync(() => {
          const row = db
            .query("SELECT COUNT(*) AS n FROM shard_cache")
            .get() as { n: number };
          return row.n;
        }),
    };
  }),
);
