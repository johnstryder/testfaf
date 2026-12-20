#!/usr/bin/env bun
/**
 * Fan-out cost of `mutate_diff`.
 *
 * Builds a Bun project, applies a diff that adds `--functions` small functions to one module
 * (each yields several mutants), pads the repo with `--padding` unrelated files so forks are not
 * trivially small, and runs `mutate_diff` for every isolation x concurrency pair. Reports wall
 * time, per-mutant cost, fork overhead, and speedup over one slot.
 *
 *   bun run bench/mutate-diff-fanout.ts [--functions 20] [--padding 2000] [--test-files 8]
 *     [--work-ms 20] [--concurrency 1,4,8,16] [--isolation process,namespace]
 */
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { defaultTestfafConfig, isFirecrackerAvailable } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";
import { cloneDirFast } from "../src/services/snapshot-store.ts";

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const functions = Number(arg("functions", "20"));
const padding = Number(arg("padding", "2000"));
const testFiles = Number(arg("test-files", "8"));
const workMs = Number(arg("work-ms", "20"));
const concurrencies = arg("concurrency", "1,4,8,16").split(",").map(Number);
const isolations = arg("isolation", "process,namespace").split(",");

const fnSource = (k: number) =>
  [
    `export const f${k} = (a: number, b: number, on: boolean): number => {`,
    `  if (on && a >= ${k}) return a * b + ${k + 1};`,
    `  return a - b;`,
    `};`,
  ].join("\n");

/** Busy-waits so every test file costs roughly `workMs`, like a real suite would. */
const testSource = (t: number) => {
  const mine = Array.from({ length: functions }, (_, k) => k).filter((k) => k % testFiles === t);
  return [
    'import { expect, test } from "bun:test";',
    `import { ${mine.map((k) => `f${k}`).join(", ") || "f0"} } from "../src/lib.ts";`,
    `const spin = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) {} };`,
    `test("work", () => spin(${workMs}));`,
    // Asserts the big-a branch exactly and the small-a branch only loosely: some mutants survive.
    ...mine.map((k) => `test("f${k}", () => { expect(f${k}(${k + 10}, 2, true)).toBe(${(k + 10) * 2 + k + 1}); expect(f${k}(0, 2, false)).toBeLessThan(5); });`),
  ].join("\n");
};

const files: Record<string, string> = {
  "package.json": "{}",
  "src/lib.ts": "export {};\n",
};
for (let t = 0; t < testFiles; t++) files[`test/t${t}.test.ts`] = 'import { test } from "bun:test";\ntest("ok", () => {});\n';
const padDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-mutbench-src-"));
for (const [rel, body] of Object.entries(files)) {
  Fs.mkdirSync(Path.dirname(Path.join(padDir, rel)), { recursive: true });
  Fs.writeFileSync(Path.join(padDir, rel), body);
}
for (let p = 0; p < padding; p++) {
  const dir = Path.join(padDir, "assets", `d${p % 50}`);
  Fs.mkdirSync(dir, { recursive: true });
  Fs.writeFileSync(Path.join(dir, `a${p}.json`), JSON.stringify({ p }));
}

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-mutbench-"));
const web = makeWebHandler({ dataDir, maxConcurrency: Math.max(...concurrencies) });
const post = async (path: string, body: unknown) => {
  const res = await web.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as any;
};

const up = await post("/v0/upload_test", { sourceDir: padDir, runner: "bun" });
const changed: Record<string, string> = {
  "src/lib.ts": `${Array.from({ length: functions }, (_, k) => fnSource(k)).join("\n\n")}\n`,
};
for (let t = 0; t < testFiles; t++) changed[`test/t${t}.test.ts`] = `${testSource(t)}\n`;
await post("/v0/modify_test", { workspaceId: up.workspaceId, files: changed });

// What a fresh fork per mutant would cost instead of one per slot.
const cloneTimes: Array<number> = [];
for (let k = 0; k < 5; k++) {
  const dst = Path.join(dataDir, `clone-probe-${k}`);
  const t0 = performance.now();
  cloneDirFast(padDir, dst);
  cloneTimes.push(performance.now() - t0);
  Fs.rmSync(dst, { recursive: true, force: true });
}
const cloneMs = cloneTimes.sort((a, b) => a - b)[2]!;

const cfg = defaultTestfafConfig({ dataDir });
if (isFirecrackerAvailable(cfg) && !isolations.includes("firecracker")) {
  console.log("(Firecracker is available: pass --isolation process,namespace,firecracker to include it.)");
}

console.log(
  `\nmutate_diff fan-out: ${functions} changed functions, ${testFiles} test files (~${workMs} ms each), ${up.fileCount} files in the repo, ${Os.cpus().length} CPUs`,
);
console.log(`fresh cloneDirFast of the repo: ${cloneMs.toFixed(1)} ms (median of 5)\n`);

const rows: Array<string> = [];
for (const isolation of isolations) {
  let serialWall = 0;
  for (const concurrency of concurrencies) {
    const r = await post("/v0/mutate_diff", { workspaceId: up.workspaceId, isolation, concurrency, maxMutants: 10_000 });
    if (r.mutantsRun === 0) throw new Error(`no mutants ran: ${r.message}`);
    if (concurrency === concurrencies[0]) serialWall = r.wallTimeMs;
    const perMutantWall = r.wallTimeMs / r.mutantsRun;
    const perMutantRun = r.summedMutantMs / r.mutantsRun;
    rows.push(
      `| ${isolation} | ${concurrency} | ${r.mutantsRun} | ${r.score.toFixed(2)} | ${r.baselineMs} | ${perMutantRun.toFixed(0)} | ${r.forkMs} | ${r.wallTimeMs.toLocaleString()} | ${perMutantWall.toFixed(1)} | ${(serialWall / r.wallTimeMs).toFixed(1)}x |`,
    );
    console.log(rows[rows.length - 1]);
  }
}

console.log("\n| Isolation | Slots | Mutants | Score | Baseline ms | Suite ms / mutant | Fork ms (total) | Wall ms | Wall ms / mutant | Speedup |");
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const row of rows) console.log(row);

await web.dispose();
Fs.rmSync(dataDir, { recursive: true, force: true });
Fs.rmSync(padDir, { recursive: true, force: true });
