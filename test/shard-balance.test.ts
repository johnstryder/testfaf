import { expect, test } from "bun:test";
import { bucketMs, imbalanceOf, planShards } from "../src/services/shard-balance.ts";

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
