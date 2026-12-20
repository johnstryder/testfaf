/** Builds the bench tree: vuejs/core at the pinned base, pruned, installed, with each fix as a diff. */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { PRUNED_PATHS, REPO, SCENARIOS, UNIT_ARGS, type Scenario } from "./config.ts";
import { parseVitestList, regressionTestsInDiff } from "./lib.ts";

export interface ShResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

export const sh = (
  cmd: ReadonlyArray<string>,
  cwd: string,
  opts: { readonly stdin?: string; readonly env?: Record<string, string> } = {},
): ShResult => {
  const started = performance.now();
  const res = Bun.spawnSync([...cmd], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...opts.env },
    ...(opts.stdin !== undefined ? { stdin: new TextEncoder().encode(opts.stdin) } : {}),
  });
  return {
    code: res.exitCode ?? 1,
    stdout: res.stdout.toString("utf-8"),
    stderr: res.stderr.toString("utf-8"),
    ms: performance.now() - started,
  };
};

export const must = (cmd: ReadonlyArray<string>, cwd: string, opts?: Parameters<typeof sh>[2]): ShResult => {
  const res = sh(cmd, cwd, opts);
  if (res.code !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${res.code}):\n${(res.stderr || res.stdout).slice(-1500)}`);
  }
  return res;
};

const git = (args: ReadonlyArray<string>, cwd: string) =>
  must(["git", "-c", "user.name=head-to-head", "-c", "user.email=bench@localhost", ...args], cwd);

export interface PreparedScenario extends Scenario {
  readonly diffPath: string;
  readonly regressionTests: ReadonlyArray<string>;
}

export interface BenchTree {
  /** vuejs/core at the bench base commit, dependencies installed, clean working tree. */
  readonly repoDir: string;
  /** SHA of the local "bench base" commit (pinned base minus PRUNED_PATHS). */
  readonly benchBaseSha: string;
  readonly scenarios: ReadonlyArray<PreparedScenario>;
  /** The unit suite every lane is measured against. */
  readonly canonicalFiles: ReadonlyArray<string>;
}

export const vitestBin = (repoDir: string): string => Path.join(repoDir, "node_modules", ".bin", "vitest");

/** Idempotent: reuses an existing clone and rebuilds the bench base commit on top of the pinned SHA. */
export const prepareBenchTree = (workDir: string): BenchTree => {
  Fs.mkdirSync(workDir, { recursive: true });
  const repoDir = Path.join(workDir, "vue-core");
  if (!Fs.existsSync(Path.join(repoDir, ".git"))) {
    must(["git", "clone", "--filter=blob:none", "--no-checkout", REPO.url, repoDir], workDir);
  }
  git(["fetch", "--quiet", "origin", REPO.baseSha, ...SCENARIOS.flatMap((s) => [s.fixSha])], repoDir);
  git(["checkout", "--quiet", "--force", "--detach", REPO.baseSha], repoDir);
  git(["clean", "-fdq"], repoDir);
  for (const p of PRUNED_PATHS) git(["rm", "-rq", "--ignore-unmatch", p], repoDir);
  // --no-verify: vuejs/core's pre-commit hook needs pnpm on PATH and lints the whole tree.
  git(["commit", "--quiet", "--no-verify", "-m", "bench: drop e2e tests (head-to-head base)"], repoDir);
  const benchBaseSha = git(["rev-parse", "HEAD"], repoDir).stdout.trim();

  must(["npx", "-y", REPO.packageManager, "install", "--frozen-lockfile"], repoDir);

  const diffDir = Path.join(workDir, "diffs");
  Fs.mkdirSync(diffDir, { recursive: true });
  const scenarios = SCENARIOS.map((s): PreparedScenario => {
    const diff = git(["diff", "--binary", `${s.fixSha}^`, s.fixSha], repoDir).stdout;
    const diffPath = Path.join(diffDir, `${s.id}.diff`);
    Fs.writeFileSync(diffPath, diff);
    must(["git", "apply", "--check", diffPath], repoDir);
    return { ...s, diffPath, regressionTests: regressionTestsInDiff(diff) };
  });

  const list = must([vitestBin(repoDir), "list", ...UNIT_ARGS.slice(1), "--filesOnly", "--json"], repoDir);
  const canonicalFiles = parseVitestList(list.stdout, repoDir);
  return { repoDir, benchBaseSha, scenarios, canonicalFiles };
};

/** Back to the clean bench base: drops an applied diff and anything a run left behind (not node_modules). */
export const resetTree = (repoDir: string): void => {
  must(["git", "checkout", "--quiet", "--force", "--", "."], repoDir);
  must(["git", "clean", "-fdq"], repoDir);
};

export const applyDiff = (repoDir: string, diffPath: string): void => {
  must(["git", "apply", diffPath], repoDir);
};
