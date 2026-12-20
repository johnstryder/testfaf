#!/usr/bin/env bun
/**
 * Head-to-head benchmark: one agent iteration on vuejs/core, per tool. See METHOD.md.
 *
 *   bun run bench:h2h                                   # the lanes that need no account
 *   bun run bench:h2h --lanes all --reps 5 --out h2h.json
 *
 * Lanes whose secrets or CLIs are missing are reported as `skipped` with the reason. The JSON
 * written to --out is the payload testfaf-web's `bun run benchmarks:publish --file` accepts.
 */
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { DEFAULT_REPS, METHOD_VERSION, REPO, SCENARIOS } from "./config.ts";
import { skippedEntry, summarize, type HeadToHeadEntry, type IterationResult, type LaneId, type Pricing } from "./lib.ts";
import { testfafLane, vitestChangedLane, vitestFullLane } from "./lanes/local.ts";
import type { Lane, LaneContext } from "./lanes/types.ts";
import { blacksmithLane, circleciLane, depotLane } from "./lanes/vendors.ts";
import { prepareBenchTree, resetTree, sh } from "./prepare.ts";

const LANES: ReadonlyArray<Lane> = [vitestFullLane, vitestChangedLane, testfafLane, blacksmithLane, depotLane, circleciLane];
const FREE_LANES: ReadonlyArray<LaneId> = ["vitest-full", "vitest-changed", "testfaf"];

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const lanesArg = flag("--lanes") ?? "free";
const wanted = new Set<string>(
  lanesArg === "all" ? LANES.map((l) => l.id) : lanesArg === "free" ? FREE_LANES : lanesArg.split(","),
);
const scenarioIds = new Set((flag("--scenarios") ?? SCENARIOS.map((s) => s.id).join(",")).split(","));
const reps = Number(flag("--reps") ?? DEFAULT_REPS);
const workDir = Path.resolve(flag("--work-dir") ?? Path.join(import.meta.dir, "..", "..", ".testfaf", "head-to-head"));
const outPath = flag("--out");
const host = flag("--host") ?? process.env.H2H_HOST ?? Os.hostname();

const log = (msg: string) => console.error(`[h2h] ${msg}`);
const pricing = JSON.parse(Fs.readFileSync(Path.join(import.meta.dir, "pricing.json"), "utf-8")) as Pricing;

for (const id of wanted) if (!LANES.some((l) => l.id === id)) throw new Error(`unknown lane ${id}`);

log(`preparing ${REPO.url}@${REPO.baseSha.slice(0, 9)} in ${workDir}`);
const tree = prepareBenchTree(workDir);
const scenarios = tree.scenarios.filter((s) => scenarioIds.has(s.id));
log(`bench base ${tree.benchBaseSha.slice(0, 9)}: ${tree.canonicalFiles.length} unit test files`);

const entries: Array<HeadToHeadEntry> = [];
for (const lane of LANES.filter((l) => wanted.has(l.id))) {
  const price = pricing.lanes[lane.id];
  const missing = lane.missing();
  if (missing.length > 0) {
    log(`${lane.id}: skipped, missing ${missing.join(", ")}`);
    for (const s of scenarios) {
      entries.push(skippedEntry(lane.id, lane.label, s.id, `missing: ${missing.join("; ")}`, price, tree.canonicalFiles.length));
    }
    continue;
  }
  const scratchDir = Path.join(workDir, "scratch", lane.id);
  Fs.mkdirSync(scratchDir, { recursive: true });
  const ctx: LaneContext = { tree, scratchDir, log: (m) => log(`${lane.id}: ${m}`) };
  try {
    log(`${lane.id}: warming on the bench base`);
    await lane.warm(ctx);
    for (const scenario of scenarios) {
      const runs: Array<IterationResult> = [];
      for (let rep = 1; rep <= reps; rep++) {
        const r = await lane.iterate(ctx, scenario, rep);
        log(`${lane.id} ${scenario.id} #${rep}: ${Math.round(r.wallMs)} ms, ${r.filesExecuted?.length ?? "?"} files, ok=${r.ok}`);
        runs.push(r);
      }
      entries.push(
        summarize({
          lane: lane.id,
          laneLabel: lane.label,
          scenario: scenario.id,
          runs,
          canonicalFiles: tree.canonicalFiles,
          regressionTests: scenario.regressionTests,
          price,
        }),
      );
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 600) : String(err);
    log(`${lane.id}: failed: ${reason}`);
    for (const s of scenarios) {
      if (!entries.some((e) => e.id === `${lane.id}:${s.id}`)) {
        entries.push({ ...skippedEntry(lane.id, lane.label, s.id, reason, price, tree.canonicalFiles.length), status: "failed" });
      }
    }
  } finally {
    await lane.dispose?.(ctx);
    resetTree(tree.repoDir);
  }
}

const testfafCommit = sh(["git", "rev-parse", "HEAD"], import.meta.dir).stdout.trim() || undefined;
const payload = {
  suite: "head-to-head",
  methodVersion: METHOD_VERSION,
  timestamp: new Date().toISOString(),
  host,
  cpus: Os.cpus().length,
  ...(testfafCommit ? { commit: testfafCommit } : {}),
  repo: { url: REPO.url, baseSha: REPO.baseSha, benchBaseSha: tree.benchBaseSha, testFiles: tree.canonicalFiles.length },
  scenarios: scenarios.map((s) => ({ id: s.id, label: s.label, fixSha: s.fixSha, why: s.why, regressionTests: s.regressionTests })),
  pricingSnapshotDate: pricing.snapshotDate,
  entries,
};

const json = `${JSON.stringify(payload, null, 2)}\n`;
if (outPath) Fs.writeFileSync(outPath, json);
else process.stdout.write(json);

console.error("\nlane                 scenario  wall ms   files run/skipped  regression  cost $");
for (const e of entries) {
  const files = e.testFilesExecuted === null ? "-" : `${e.testFilesExecuted}/${e.testFilesSkipped}`;
  console.error(
    `${e.lane.padEnd(20)} ${e.scenario.padEnd(9)} ${String(e.status === "ok" ? e.wallMs : e.status).padStart(7)}   ${files.padStart(17)}  ${String(e.ranRegressionTests ?? "-").padStart(10)}  ${e.costUsd.toFixed(4)}`,
  );
}
