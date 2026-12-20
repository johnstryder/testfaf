/**
 * Lanes that need a vendor account. Each one works from its own git worktree of the bench base,
 * pushed to your fork of vuejs/core (`H2H_FORK_REMOTE`), because every vendor checks code out
 * from GitHub. Commands follow the vendors' docs as of 2026-12-19; they have not yet been run
 * against live accounts, so a first run may need small fixes (see METHOD.md, "Vendor lanes").
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { parseBlacksmithFilter, parseMarker, type IterationResult } from "../lib.ts";
import { applyDiff, must, resetTree, sh } from "../prepare.ts";
import type { Lane, LaneContext } from "./types.ts";

const OVERLAY = Path.join(import.meta.dir, "..", "overlay");
const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const hasBin = (bin: string): boolean => Bun.which(bin) !== null;

const missingCommon = (): Array<string> => (env("H2H_FORK_REMOTE") ? [] : ["H2H_FORK_REMOTE (push URL of your fork of vuejs/core)"]);

const copyTree = (from: string, to: string): void => {
  if (Fs.existsSync(from)) Fs.cpSync(from, to, { recursive: true });
};

const gitIn = (dir: string, args: ReadonlyArray<string>) =>
  must(["git", "-c", "user.name=head-to-head", "-c", "user.email=bench@localhost", ...args], dir);

/**
 * A worktree of the bench base on `branch`, plus the lane's overlay committed and force-pushed to
 * the fork. Returns its path.
 */
const pushLaneBase = (ctx: LaneContext, branch: string, overlay: ReadonlyArray<string>, extra?: (dir: string) => void): string => {
  const dir = Path.join(ctx.scratchDir, branch.replace(/\//g, "-"));
  if (Fs.existsSync(dir)) must(["git", "worktree", "remove", "--force", dir], ctx.tree.repoDir);
  gitIn(ctx.tree.repoDir, ["worktree", "add", "--force", "-B", branch, dir, ctx.tree.benchBaseSha]);
  copyTree(Path.join(OVERLAY, "common"), dir);
  for (const o of overlay) copyTree(Path.join(OVERLAY, o), dir);
  extra?.(dir);
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "--quiet", "--no-verify", "--allow-empty", "-m", `bench: ${branch} overlay`]);
  gitIn(dir, ["push", "--quiet", "--force", env("H2H_FORK_REMOTE")!, `HEAD:refs/heads/${branch}`]);
  return dir;
};

const fromSummary = (log: string, wallMs: number, billedMs: number, ok: boolean, note?: string): IterationResult => {
  const s = parseMarker(log);
  return {
    ok: ok && (s?.ok ?? false),
    wallMs,
    billedMs,
    filesExecuted: s?.files ?? null,
    testsExecuted: s?.tests ?? null,
    failedTests: s?.failed ?? null,
    ...(note || !s ? { note: note ?? "no H2H_RESULT line in the log" } : {}),
  };
};

// ---------------------------------------------------------------------------------------------
// Blacksmith Testbox + @useblacksmith/vitest

const BLACKSMITH_BRANCH = "h2h/blacksmith-base";
let testboxId: string | undefined;
let blacksmithDir: string | undefined;

/** Registers `blacksmith()` in vuejs/core's vitest config, as docs.blacksmith.sh shows. */
export const addBlacksmithPlugin = (config: string): string => {
  if (config.includes("@useblacksmith/vitest")) return config;
  const withImport = config.replace(
    /^(import .*\n)(?!import )/m,
    `$1import blacksmith from '@useblacksmith/vitest'\n`,
  );
  return withImport.replace(/export default defineConfig\(\{\n/, "export default defineConfig({\n  plugins: [blacksmith()],\n");
};

export const blacksmithLane: Lane = {
  id: "blacksmith-testbox",
  label: "Blacksmith Testbox + Vitest Test Selection",
  missing: () => [
    ...missingCommon(),
    ...(hasBin("blacksmith") ? [] : ["blacksmith CLI (curl -fsSL https://get.blacksmith.sh | sh)"]),
    ...(env("BLACKSMITH_API_TOKEN") ? [] : ["BLACKSMITH_API_TOKEN (blacksmith org-token create)"]),
    ...(env("BLACKSMITH_ORG") ? [] : ["BLACKSMITH_ORG (organization slug)"]),
  ],
  warm: async (ctx) => {
    must(["blacksmith", "auth", "login", "--api-token", "-", "--non-interactive", "--organization", env("BLACKSMITH_ORG")!], ctx.tree.repoDir, {
      stdin: env("BLACKSMITH_API_TOKEN")!,
    });
    blacksmithDir = pushLaneBase(ctx, BLACKSMITH_BRANCH, [], (dir) => {
      const cfg = Path.join(dir, "vitest.config.ts");
      Fs.writeFileSync(cfg, addBlacksmithPlugin(Fs.readFileSync(cfg, "utf-8")));
      must(["npx", "-y", "pnpm@12.29.0", "add", "-Dw", "@useblacksmith/vitest"], dir);
    });
    const workflow = env("BLACKSMITH_TESTBOX_WORKFLOW") ?? "blacksmith-testbox.yml";
    const warm = must(["blacksmith", "testbox", "warmup", workflow, "--ref", BLACKSMITH_BRANCH, "--idle-timeout", "60"], blacksmithDir);
    testboxId = /tbx_[a-z0-9]+/i.exec(warm.stdout + warm.stderr)?.[0];
    if (!testboxId) throw new Error(`no testbox id in warmup output:\n${warm.stdout}`);
    must(["blacksmith", "testbox", "status", "--id", testboxId, "--wait", "--wait-timeout", "15m"], blacksmithDir);
    // Untimed full run on the base: seeds the plugin's record, as a previous green run would.
    sh(["blacksmith", "testbox", "run", "--id", testboxId, "npx vitest run --project 'unit*'"], blacksmithDir);
  },
  iterate: async (ctx, scenario) => {
    const dir = blacksmithDir!;
    resetTree(dir);
    applyDiff(dir, scenario.diffPath);
    try {
      const cmd =
        "npx vitest run --project 'unit*' --reporter=default --reporter=json --outputFile=h2h.json; s=$?; node h2h-report.mjs h2h.json; exit $s";
      const res = sh(["blacksmith", "testbox", "run", "--id", testboxId!, cmd], dir);
      const log = res.stdout + res.stderr;
      const filter = parseBlacksmithFilter(log);
      return fromSummary(
        log,
        res.ms,
        res.ms,
        res.code === 0,
        filter ? `plugin: filtered out ${filter.filteredOut} of ${filter.total}` : "no [blacksmith] filter line: the plugin ran every test",
      );
    } finally {
      resetTree(dir);
    }
  },
  dispose: async (ctx) => {
    if (testboxId) sh(["blacksmith", "testbox", "stop", "--id", testboxId], ctx.tree.repoDir);
  },
};

// ---------------------------------------------------------------------------------------------
// Depot CI

const DEPOT_BRANCH = "h2h/depot-base";
let depotDir: string | undefined;

export const depotLane: Lane = {
  id: "depot-ci",
  label: "Depot CI (full suite)",
  missing: () => [
    ...missingCommon(),
    ...(hasBin("depot") ? [] : ["depot CLI (https://depot.dev/docs/cli/installation)"]),
    ...(env("DEPOT_TOKEN") ? [] : ["DEPOT_TOKEN (Depot org API token)"]),
  ],
  warm: async (ctx) => {
    depotDir = pushLaneBase(ctx, DEPOT_BRANCH, ["depot"]);
    // Untimed run on the base fills Depot Cache (pnpm store) the way a previous CI run would.
    const run = sh(["depot", "ci", "run", "--workflow", ".depot/workflows/h2h.yml", "--job", "unit", ...depotOrg()], depotDir);
    const id = depotRunId(run.stdout + run.stderr);
    if (id) sh(["depot", "ci", "status", id, "--wait", ...depotOrg()], depotDir);
  },
  iterate: async (ctx, scenario) => {
    const dir = depotDir!;
    resetTree(dir);
    applyDiff(dir, scenario.diffPath);
    try {
      const started = performance.now();
      const run = sh(["depot", "ci", "run", "--workflow", ".depot/workflows/h2h.yml", "--job", "unit", ...depotOrg()], dir);
      const id = depotRunId(run.stdout + run.stderr);
      if (!id) throw new Error(`no run id in depot ci run output:\n${run.stdout}${run.stderr}`);
      const status = sh(["depot", "ci", "status", id, "--wait", ...depotOrg()], dir);
      const wallMs = performance.now() - started;
      const logs = sh(["depot", "ci", "logs", id, ...depotOrg()], dir);
      // Billed per second for the job; until the run's job duration is read from the API, the
      // wall time (which also includes queueing) is an upper bound.
      return fromSummary(logs.stdout + logs.stderr, wallMs, wallMs, status.code === 0, "billed time = wall time (upper bound)");
    } finally {
      resetTree(dir);
    }
  },
};

const depotOrg = (): Array<string> => (env("DEPOT_ORG_ID") ? ["--org", env("DEPOT_ORG_ID")!] : []);

/** `depot ci run` prints the run id with a dashboard link; take the id-looking token. */
export const depotRunId = (out: string): string | undefined =>
  /(?:run[ _-]?id|Run)[:\s]+([A-Za-z0-9_-]{6,})/i.exec(out)?.[1] ?? /\/runs?\/([A-Za-z0-9_-]{6,})/.exec(out)?.[1];

// ---------------------------------------------------------------------------------------------
// CircleCI Smarter Testing (test impact analysis)

const CIRCLE_BASE = "h2h/circleci-base";
let circleDir: string | undefined;

const circle = async <T>(path: string): Promise<T> => {
  const res = await fetch(`https://circleci.com/api/v2${path}`, { headers: { "Circle-Token": env("CIRCLECI_TOKEN")! } });
  if (!res.ok) throw new Error(`CircleCI ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface CircleJob {
  readonly job_number?: number;
  readonly status: string;
  readonly started_at?: string;
  readonly stopped_at?: string;
}

/** Waits for the pipeline the push of `branch` started, and returns its finished `unit` job. */
const waitForJob = async (branch: string, since: number): Promise<CircleJob> => {
  const slug = `gh/${env("H2H_FORK_SLUG")}`;
  for (let i = 0; i < 360; i++) {
    const { items } = await circle<{ items: Array<{ id: string; created_at: string }> }>(
      `/project/${slug}/pipeline?branch=${encodeURIComponent(branch)}`,
    );
    const pipeline = items.find((p) => Date.parse(p.created_at) >= since - 5_000);
    if (pipeline) {
      const { items: workflows } = await circle<{ items: Array<{ id: string; status: string }> }>(`/pipeline/${pipeline.id}/workflow`);
      const done = workflows[0] && !["running", "on_hold", "not_run"].includes(workflows[0].status);
      if (done) {
        const { items: jobs } = await circle<{ items: Array<CircleJob> }>(`/workflow/${workflows[0]!.id}/job`);
        if (jobs[0]) return jobs[0];
      }
    }
    await sleep(5_000);
  }
  throw new Error(`CircleCI pipeline for ${branch} did not finish in 30 minutes`);
};

export const circleciLane: Lane = {
  id: "circleci-smarter",
  label: "CircleCI Smarter Testing",
  missing: () => [
    ...missingCommon(),
    ...(env("H2H_FORK_SLUG") ? [] : ["H2H_FORK_SLUG (owner/repo of the fork, as CircleCI knows it)"]),
    ...(env("CIRCLECI_TOKEN") ? [] : ["CIRCLECI_TOKEN (CircleCI personal API token)"]),
    ...(Fs.existsSync(Path.join(OVERLAY, "circleci", ".circleci", "test-suites.yml"))
      ? []
      : ['overlay/circleci/.circleci/test-suites.yml (circleci testsuite generate "ci tests", see METHOD.md)']),
  ],
  warm: async (ctx) => {
    const since = Date.now();
    circleDir = pushLaneBase(ctx, CIRCLE_BASE, ["circleci"]);
    // The base branch runs every test and records the impact analysis the iterations select from.
    await waitForJob(CIRCLE_BASE, since);
  },
  iterate: async (ctx, scenario, rep) => {
    const dir = circleDir!;
    const branch = `h2h/circleci-${scenario.id}-${rep}-${Date.now()}`;
    resetTree(dir);
    const HEAD_BEFORE = gitIn(dir, ["rev-parse", "HEAD"]).stdout.trim();
    applyDiff(dir, scenario.diffPath);
    try {
      gitIn(dir, ["add", "-A"]);
      gitIn(dir, ["commit", "--quiet", "--no-verify", "-m", `bench: ${scenario.id} rep ${rep}`]);
      const started = Date.now();
      gitIn(dir, ["push", "--quiet", env("H2H_FORK_REMOTE")!, `HEAD:refs/heads/${branch}`]);
      const job = await waitForJob(branch, started);
      const wallMs = Date.parse(job.stopped_at ?? new Date().toISOString()) - started;
      const billedMs = job.started_at && job.stopped_at ? Date.parse(job.stopped_at) - Date.parse(job.started_at) : wallMs;
      const tests = await circle<{ items: Array<{ file?: string; classname?: string; result: string }> }>(
        `/project/gh/${env("H2H_FORK_SLUG")}/${job.job_number}/tests`,
      );
      const files = [...new Set(tests.items.map((t) => t.file ?? t.classname ?? "").filter(Boolean))].sort();
      const failed = tests.items.filter((t) => t.result === "failure").length;
      return {
        ok: job.status === "success",
        wallMs,
        billedMs,
        filesExecuted: files,
        testsExecuted: tests.items.length,
        failedTests: failed,
        note: "files from store_test_results (JUnit); the first page of /tests only",
      };
    } finally {
      gitIn(dir, ["reset", "--quiet", "--hard", HEAD_BEFORE]);
      sh(["git", "push", "--quiet", env("H2H_FORK_REMOTE")!, `:refs/heads/${branch}`], dir);
    }
  },
};
