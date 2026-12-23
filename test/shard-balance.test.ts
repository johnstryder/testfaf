import { expect, test } from "bun:test";
import { bucketMs, imbalanceOf, planShards, predictWallMs, suggestShards } from "../src/services/shard-balance.ts";

const est = (o: Record<string, number>) => new Map(Object.entries(o));
const noLayout = new Map<string, number>();
const sorted = (buckets: ReadonlyArray<ReadonlyArray<string>>) => buckets.map((b) => [...b].sort());

test("durations are rounded to powers of two, so small drift keeps the same weight", () => {
  expect([bucketMs(0), bucketMs(1), bucketMs(150), bucketMs(170), bucketMs(200), bucketMs(1000)]).toEqual([
    1, 1, 128, 128, 256, 1024,
  ]);
});

test("LPT puts the slowest file alone and spreads the rest over the least-loaded shards", () => {
  const plan = planShards({
    files: ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"],
    count: 2,
    estimates: est({ "a.test.ts": 800, "b.test.ts": 100, "c.test.ts": 100, "d.test.ts": 100, "e.test.ts": 100 }),
    layout: noLayout,
  });
  expect(sorted(plan.buckets)).toEqual([["a.test.ts"], ["b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"]]);
  expect(plan.repacked).toBe(true);
});

test("with no history every file weighs the same, and ties go by path", () => {
  const plan = planShards({
    files: ["d.test.ts", "b.test.ts", "c.test.ts", "a.test.ts"],
    count: 2,
    estimates: new Map(),
    layout: noLayout,
  });
  expect(plan.buckets).toEqual([
    ["a.test.ts", "c.test.ts"],
    ["b.test.ts", "d.test.ts"],
  ]);
});

test("a file with no estimate weighs the median of the files that have one", () => {
  const plan = planShards({
    files: ["big.test.ts", "new.test.ts", "s1.test.ts", "s2.test.ts"],
    count: 2,
    estimates: est({ "big.test.ts": 1000, "s1.test.ts": 10, "s2.test.ts": 10 }),
    layout: noLayout,
  });
  // Median of {1024, 8, 8} is 8: the new file joins the small ones, not the big one.
  expect(sorted(plan.buckets)).toEqual([["big.test.ts"], ["new.test.ts", "s1.test.ts", "s2.test.ts"]]);
});

test("a balanced frozen layout is kept even when a repack would shuffle files", () => {
  // Shard 0 holds a+d, shard 1 holds b+c: loads 256 and 256. LPT would pair them differently.
  const layout = new Map([
    ["a.test.ts", 0],
    ["d.test.ts", 0],
    ["b.test.ts", 1],
    ["c.test.ts", 1],
  ]);
  const plan = planShards({
    files: ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"],
    count: 2,
    estimates: est({ "a.test.ts": 128, "b.test.ts": 128, "c.test.ts": 128, "d.test.ts": 128 }),
    layout,
  });
  expect(plan.buckets).toEqual([
    ["a.test.ts", "d.test.ts"],
    ["b.test.ts", "c.test.ts"],
  ]);
  expect(plan.repacked).toBe(false);
});

test("a frozen layout is repacked once its idle share passes 20% and LPT does better", () => {
  const layout = new Map([
    ["slow.test.ts", 0],
    ["x.test.ts", 0],
    ["y.test.ts", 1],
    ["z.test.ts", 1],
  ]);
  const plan = planShards({
    files: ["slow.test.ts", "x.test.ts", "y.test.ts", "z.test.ts"],
    count: 2,
    estimates: est({ "slow.test.ts": 1000, "x.test.ts": 100, "y.test.ts": 100, "z.test.ts": 100 }),
    layout,
  });
  expect(sorted(plan.buckets)).toEqual([["slow.test.ts"], ["x.test.ts", "y.test.ts", "z.test.ts"]]);
  expect(plan.repacked).toBe(true);
  // The split it replaced, so a caller holding cached results for it can keep it.
  expect(plan.frozen).toEqual([
    ["slow.test.ts", "x.test.ts"],
    ["y.test.ts", "z.test.ts"],
  ]);
});

test("an imbalance no partition can fix does not churn the frozen layout", () => {
  // One file dominates; it already sits alone, so a repack could not shorten the run.
  const layout = new Map([
    ["huge.test.ts", 0],
    ["a.test.ts", 1],
    ["b.test.ts", 1],
  ]);
  const plan = planShards({
    files: ["huge.test.ts", "a.test.ts", "b.test.ts"],
    count: 2,
    estimates: est({ "huge.test.ts": 5000, "a.test.ts": 10, "b.test.ts": 300 }),
    layout,
  });
  expect(plan.buckets).toEqual([["huge.test.ts"], ["a.test.ts", "b.test.ts"]]);
  expect(plan.repacked).toBe(false);
});

test("a new file joins the least-loaded shard without moving the others", () => {
  const layout = new Map([
    ["a.test.ts", 0],
    ["b.test.ts", 1],
    ["c.test.ts", 1],
  ]);
  const plan = planShards({
    files: ["a.test.ts", "b.test.ts", "c.test.ts", "new.test.ts"],
    count: 2,
    estimates: est({ "a.test.ts": 100, "b.test.ts": 100, "c.test.ts": 100 }),
    layout,
  });
  expect(plan.buckets).toEqual([
    ["a.test.ts", "new.test.ts"],
    ["b.test.ts", "c.test.ts"],
  ]);
  expect(plan.repacked).toBe(false);
});

test("a layout for a different shard count, or a shard index past the count, is not trusted", () => {
  const plan = planShards({
    files: ["a.test.ts", "b.test.ts"],
    count: 2,
    estimates: new Map(),
    layout: new Map([
      ["a.test.ts", 5],
      ["b.test.ts", 0],
    ]),
  });
  expect(sorted(plan.buckets)).toEqual([["b.test.ts"], ["a.test.ts"]]);
  expect(plan.buckets.flat().sort()).toEqual(["a.test.ts", "b.test.ts"]);
});

test("every file lands in exactly one shard and no shard is empty", () => {
  const files = Array.from({ length: 37 }, (_, i) => `f${i}.test.ts`);
  const estimates = new Map(files.map((f, i) => [f, (i * 7919) % 1000]));
  const layout = new Map(files.slice(0, 20).map((f, i) => [f, i % 5]));
  const plan = planShards({ files, count: 8, estimates, layout });
  expect(plan.buckets.flat().sort()).toEqual([...files].sort());
  expect(plan.buckets.every((b) => b.length > 0)).toBe(true);
  expect(plan.buckets.length).toBe(8);
});

test("the same inputs always give the same plan", () => {
  const files = ["c.test.ts", "a.test.ts", "b.test.ts", "d.test.ts", "e.test.ts"];
  const estimates = est({ "a.test.ts": 40, "b.test.ts": 300, "c.test.ts": 40, "d.test.ts": 90 });
  const one = planShards({ files, count: 3, estimates, layout: noLayout });
  const two = planShards({ files: [...files].reverse(), count: 3, estimates, layout: noLayout });
  expect(two.buckets).toEqual(one.buckets);
});

test("imbalance: max over mean, tail waste and the floor set by the longest file", () => {
  expect(imbalanceOf([100, 300], { "a.test.ts": 250, "b.test.ts": 40 })).toEqual({
    maxOverMean: 1.5,
    tailWasteMs: 200,
    floorMs: 250,
  });
  // The floor is unknown when no runner reported per-file times.
  expect(imbalanceOf([100, 100, 100], {})).toEqual({ maxOverMean: 1, tailWasteMs: 0 });
  expect(imbalanceOf([], {})).toBeUndefined();
  expect(imbalanceOf([0, 0], {})).toEqual({ maxOverMean: 1, tailWasteMs: 0 });
});

test("shard-count model: Maven on 4 vCPU explains 0.6x at 4 shards and suggests fewer", () => {
  // Cold JVM startup dominates: 4 JVMs contending on 4 vCPUs is slower than serial (0.6x).
  const input = { s: 3000, sCpu: 6000, W: 800, C: 4, fileCount: 8, longestFileMs: 100 };
  const wall1 = predictWallMs(1, input);
  const wall4 = predictWallMs(4, input);
  expect(wall4).toBeGreaterThan(wall1);
  expect(wall1 / wall4).toBeCloseTo(0.61, 1);

  const suggested = suggestShards(input);
  expect(suggested).toEqual({
    shards: 2,
    predictedWallMs: 3400,
    basis: { s: 3000, sCpu: 6000, W: 800, C: 4, longestFileMs: 100 },
  });

  // With even less test work, 1 shard beats 2.
  expect(suggestShards({ ...input, W: 400, sCpu: 7000 })?.shards).toBe(1);
});

test("shard-count model: Firecracker-in-CF nested KVM picks 4 VMs over 8 and 16 on 4 vCPU", () => {
  const input = { s: 200, sCpu: 250, W: 4400, C: 4, fileCount: 16, longestFileMs: 275 };
  const wall4 = predictWallMs(4, input);
  const wall8 = predictWallMs(8, input);
  const wall16 = predictWallMs(16, input);
  expect(wall4).toBeLessThan(wall8);
  expect(wall8).toBeLessThan(wall16);

  const suggested = suggestShards(input);
  expect(suggested).toEqual({
    shards: 4,
    predictedWallMs: 1350,
    basis: { s: 200, sCpu: 250, W: 4400, C: 4, longestFileMs: 275 },
  });
});

test("shard-count model: longest single file sets the floor and avoids extra shards", () => {
  // 32 files where one 5 s spec dominates; 2 shards already hit the floor, so 16 wastes startup.
  const suggested = suggestShards({ s: 50, W: 5310, C: 16, fileCount: 32, longestFileMs: 5000 });
  expect(suggested?.shards).toBe(2);
  expect(suggested?.predictedWallMs).toBe(5050);
  // sCpu defaults to s when not separately measured.
  expect(suggested?.basis.sCpu).toBe(50);
});

test("shard-count model: fast-start balanced suite uses all available cores", () => {
  const suggested = suggestShards({ s: 25, W: 2400, C: 16, fileCount: 16, longestFileMs: 150 });
  expect(suggested?.shards).toBe(16);
  expect(suggested?.predictedWallMs).toBe(175);
});

test("shard-count model: edge cases (maxShards cap, zero work, invalid inputs)", () => {
  expect(suggestShards({ s: 25, W: 2400, C: 16, fileCount: 16, maxShards: 1 })?.shards).toBe(1);
  expect(suggestShards({ s: 20, W: 0, C: 8, fileCount: 4 })?.shards).toBe(1);
  expect(suggestShards({ s: 20, W: 100, C: 4, fileCount: 0 })).toBeUndefined();
  expect(suggestShards({ s: -1, W: 100, C: 4, fileCount: 4 })).toBeUndefined();
  expect(suggestShards({ s: 20, W: 100, C: 0, fileCount: 4 })).toBeUndefined();
});
