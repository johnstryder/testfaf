/**
 * Shard balancing: how a run's test files are split into shards, and how even the split was.
 *
 * A shard's cache key is its exact file set, so the split is kept **frozen** between runs:
 * every file goes back to the shard it had last time, and new files join the least-loaded
 * shard. The split is repacked with LPT (longest processing time first) only when the frozen
 * one leaves a shard empty, or wastes more than `REPACK_IDLE_SHARE` of the shard time and LPT
 * would finish sooner, and even then a caller keeps the frozen split when every one of its
 * shards is already cached. Durations are rounded to powers of two first, so small drift between
 * runs changes nothing. See docs/explore/shard-balancing.md.
 */

/**
 * Repack once the shards would sit idle for more than this share of the run, waiting on the
 * slowest one: `tailWaste / (N · max) > 0.2`, the same as `maxOverMean > 1.25`.
 */
export const REPACK_IDLE_SHARE = 0.2;

/** Default minimum ratio of real test work to startup cost per shard (`k` in `W / (k·s)`). */
export const DEFAULT_MIN_WORK_PER_SHARD_RATIO = 1;

/** A duration rounded to the nearest power of two (on a log scale), at least 1. */
export const bucketMs = (ms: number): number => 2 ** Math.max(0, Math.round(Math.log2(Math.max(1, ms))));

/**
 * Estimates total test work `W` (ms) for `files` from per-file duration `estimates`.
 * Files without an estimate take the median of those that have one.
 * Returns `null` when none of `files` has an estimate yet.
 */
export const estimateTotalWorkMs = (
  files: ReadonlyArray<string>,
  estimates: ReadonlyMap<string, number>,
): number | null => {
  const known = files.filter((f) => estimates.has(f)).map((f) => estimates.get(f)!);
  if (known.length === 0) return null;
  const fallback = median(known);
  return files.reduce((sum, f) => sum + (estimates.get(f) ?? fallback), 0);
};

/**
 * Option B shard cap: caps the shard count for slow-start runners so each shard does at least
 * `k · s` ms of real test work (`floor(W / (k · s))`, at least 1). When `startupMs <= 0` or
 * `k <= 0`, returns `maxShards`. When `totalWorkMs` is `null` (no duration history yet),
 * returns `1` so the first run avoids paying N cold startups before `W` is known.
 */
export const capShardsByStartup = (opts: {
  readonly maxShards: number;
  readonly totalWorkMs: number | null;
  readonly startupMs: number;
  readonly minWorkRatio?: number;
}): number => {
  const maxShards = Math.max(1, Math.floor(opts.maxShards));
  const k = opts.minWorkRatio ?? DEFAULT_MIN_WORK_PER_SHARD_RATIO;
  if (!(opts.startupMs > 0) || !(k > 0)) return maxShards;
  if (opts.totalWorkMs === null) return 1;
  const cap = Math.max(1, Math.floor(opts.totalWorkMs / (k * opts.startupMs)));
  return Math.min(maxShards, cap);
};

export interface ShardPlan {
  /** The files of each shard, each sorted by path. No shard is empty. */
  readonly buckets: Array<Array<string>>;
  /** True when the plan is a fresh LPT packing rather than the frozen layout. */
  readonly repacked: boolean;
  /**
   * The frozen split, new files placed, whether or not it was chosen. A caller that holds a
   * cached result for every one of its shards should keep it: a hit costs nothing, however uneven.
   */
  readonly frozen: Array<Array<string>>;
}

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const median = (values: ReadonlyArray<number>): number => {
  const s = [...values].sort((a, b) => a - b);
  return s.length === 0 ? 1 : s[Math.floor((s.length - 1) / 2)]!;
};

interface Packing {
  readonly buckets: Array<Array<string>>;
  readonly loads: Array<number>;
}

/** Places each file, heaviest first and then by path, on the least-loaded shard (lowest index on ties). */
const placeLpt = (packing: Packing, files: ReadonlyArray<string>, weight: (f: string) => number): void => {
  const order = [...files].sort((a, b) => weight(b) - weight(a) || byPath(a, b));
  for (const file of order) {
    let target = 0;
    for (let i = 1; i < packing.loads.length; i++) if (packing.loads[i]! < packing.loads[target]!) target = i;
    packing.buckets[target]!.push(file);
    packing.loads[target]! += weight(file);
  }
};

const empty = (count: number): Packing => ({
  buckets: Array.from({ length: count }, () => []),
  loads: Array.from({ length: count }, () => 0),
});

const idleShare = (loads: ReadonlyArray<number>): number => {
  const max = Math.max(...loads);
  return max === 0 ? 0 : (loads.length * max - loads.reduce((a, b) => a + b, 0)) / (loads.length * max);
};

/**
 * Splits `files` into at most `count` shards. `estimates` holds past per-file durations in ms;
 * a file without one weighs the median of those that have one. `layout` maps a file to the
 * shard index it had last time with this shard count.
 */
export const planShards = (opts: {
  readonly files: ReadonlyArray<string>;
  readonly count: number;
  readonly estimates: ReadonlyMap<string, number>;
  readonly layout: ReadonlyMap<string, number>;
}): ShardPlan => {
  const files = [...new Set(opts.files)];
  if (files.length === 0) return { buckets: [], repacked: false, frozen: [] };
  const count = Math.max(1, Math.min(opts.count, files.length));

  const known = files.filter((f) => opts.estimates.has(f)).map((f) => bucketMs(opts.estimates.get(f)!));
  const fallback = median(known);
  const weight = (f: string) => (opts.estimates.has(f) ? bucketMs(opts.estimates.get(f)!) : fallback);

  const lpt = empty(count);
  placeLpt(lpt, files, weight);

  const frozen = empty(count);
  const placed = new Set<string>();
  for (const file of files) {
    const idx = opts.layout.get(file);
    if (idx === undefined || !Number.isInteger(idx) || idx < 0 || idx >= count) continue;
    frozen.buckets[idx]!.push(file);
    frozen.loads[idx]! += weight(file);
    placed.add(file);
  }
  const hadLayout = placed.size > 0;
  placeLpt(frozen, files.filter((f) => !placed.has(f)), weight);

  const repack =
    !hadLayout ||
    frozen.buckets.some((b) => b.length === 0) ||
    (idleShare(frozen.loads) > REPACK_IDLE_SHARE && Math.max(...lpt.loads) < Math.max(...frozen.loads));
  const final = (p: Packing) => p.buckets.filter((b) => b.length > 0).map((b) => [...b].sort(byPath));
  return { buckets: final(repack ? lpt : frozen), repacked: repack, frozen: final(frozen) };
};

export interface Imbalance {
  /** Slowest shard over the mean shard. 1 is perfectly even. */
  readonly maxOverMean: number;
  /** `N · max − Σ shard ms`: shard time spent waiting on the slowest shard. */
  readonly tailWasteMs: number;
  /** The longest single file, when the runner reported per-file times: no split beats it. */
  readonly floorMs?: number;
}

/** How even a run's executed shards were, from each shard's time and any per-file times. */
export const imbalanceOf = (
  shardMs: ReadonlyArray<number>,
  fileMs: Readonly<Record<string, number>>,
): Imbalance | undefined => {
  if (shardMs.length === 0) return undefined;
  const max = Math.max(...shardMs);
  const sum = shardMs.reduce((a, b) => a + b, 0);
  const mean = sum / shardMs.length;
  const floors = Object.values(fileMs);
  return {
    maxOverMean: mean === 0 ? 1 : Math.round((max / mean) * 100) / 100,
    tailWasteMs: Math.round(shardMs.length * max - sum),
    ...(floors.length > 0 ? { floorMs: Math.round(Math.max(...floors)) } : {}),
  };
};
