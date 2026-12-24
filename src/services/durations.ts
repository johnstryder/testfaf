import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { IsolationMode, RunnerKind } from "../schema.ts";
import { TestfafDb } from "./snapshot-store.ts";

/** Weight of the newest sample in a file's moving average. */
export const DURATION_EMA_ALPHA = 0.3;

/**
 * What shard balancing remembers, keyed by `repoId` + runner so it outlives workspaces: a
 * moving average of each file's duration, and the split each shard count used last time.
 */
export interface FileDurationsService {
  /** The estimated ms of each of `files` that has one. */
  readonly estimates: (
    repoId: string,
    runner: RunnerKind,
    files: ReadonlyArray<string>,
  ) => Effect.Effect<Map<string, number>>;
  /** Folds one run's per-file times into the moving averages. */
  readonly record: (repoId: string, runner: RunnerKind, timings: Readonly<Record<string, number>>) => Effect.Effect<void>;
  /** The shard index each file had last time with `shardCount` shards. */
  readonly layout: (repoId: string, runner: RunnerKind, shardCount: number) => Effect.Effect<Map<string, number>>;
  /** Remembers which shard each file of `buckets` went to. Files not named keep their entry. */
  readonly saveLayout: (
    repoId: string,
    runner: RunnerKind,
    buckets: ReadonlyArray<ReadonlyArray<string>>,
  ) => Effect.Effect<void>;
  /** Cached startup time `s` (ms) for `(runner, isolation)`, or `null` when not calibrated yet. */
  readonly calibration: (
    runner: RunnerKind,
    isolation: IsolationMode,
  ) => Effect.Effect<number | null>;
  /** Caches the measured startup time `s` (ms) for `(runner, isolation)`. */
  readonly saveCalibration: (
    runner: RunnerKind,
    isolation: IsolationMode,
    startupMs: number,
  ) => Effect.Effect<void>;
}

export class FileDurations extends Context.Service<FileDurations, FileDurationsService>()("FileDurations") {}

export const SqliteFileDurationsLive = Layer.effect(
  FileDurations,
  Effect.gen(function* () {
    const db = yield* TestfafDb;

    return {
      estimates: (repoId, runner, files) =>
        Effect.sync(() => {
          const out = new Map<string, number>();
          const get = db.query(
            "SELECT ema_ms FROM file_durations WHERE repo_id = ?1 AND runner = ?2 AND file = ?3",
          );
          for (const file of files) {
            const row = get.get(repoId, runner, file) as { ema_ms: number } | null;
            if (row) out.set(file, row.ema_ms);
          }
          return out;
        }),

      record: (repoId, runner, timings) =>
        Effect.sync(() => {
          const now = new Date().toISOString();
          const upsert = db.query(
            `INSERT INTO file_durations (repo_id, runner, file, ema_ms, samples, updated_at)
             VALUES (?1, ?2, ?3, ?4, 1, ?5)
             ON CONFLICT (repo_id, runner, file) DO UPDATE SET
               ema_ms = ?6 * excluded.ema_ms + (1 - ?6) * file_durations.ema_ms,
               samples = file_durations.samples + 1,
               updated_at = excluded.updated_at`,
          );
          db.transaction(() => {
            for (const [file, ms] of Object.entries(timings)) {
              upsert.run(repoId, runner, file, ms, now, DURATION_EMA_ALPHA);
            }
          })();
        }),

      layout: (repoId, runner, shardCount) =>
        Effect.sync(() => {
          const rows = db
            .query(
              "SELECT file, shard_index FROM shard_layouts WHERE repo_id = ?1 AND runner = ?2 AND shard_count = ?3",
            )
            .all(repoId, runner, shardCount) as Array<{ file: string; shard_index: number }>;
          return new Map(rows.map((r) => [r.file, r.shard_index]));
        }),

      saveLayout: (repoId, runner, buckets) =>
        Effect.sync(() => {
          const upsert = db.query(
            `INSERT OR REPLACE INTO shard_layouts (repo_id, runner, shard_count, file, shard_index)
             VALUES (?1, ?2, ?3, ?4, ?5)`,
          );
          db.transaction(() => {
            buckets.forEach((files, idx) => {
              for (const file of files) upsert.run(repoId, runner, buckets.length, file, idx);
            });
          })();
        }),

      calibration: (runner, isolation) =>
        Effect.sync(() => {
          const row = db
            .query("SELECT startup_ms FROM runner_calibrations WHERE runner = ?1 AND isolation = ?2")
            .get(runner, isolation) as { startup_ms: number } | null;
          return row ? row.startup_ms : null;
        }),

      saveCalibration: (runner, isolation, startupMs) =>
        Effect.sync(() => {
          db.query(
            `INSERT OR REPLACE INTO runner_calibrations (runner, isolation, startup_ms, updated_at)
             VALUES (?1, ?2, ?3, ?4)`,
          ).run(runner, isolation, startupMs, new Date().toISOString());
        }),
    };
  }),
);
