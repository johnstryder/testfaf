#!/usr/bin/env bun
/**
 * Full-suite benchmarks of `testfaf` on real open-source repositories, next to each
 * project's own test command.
 *
 * For every repository (pinned to one commit) it measures:
 *   1. stock     — the project's own full-suite command (one warm-up, then the median of --repeat runs)
 *   2. cold      — testfaf `all`, N shards, empty result cache (first run, then --repeat runs with noCache)
 *   3. warm      — testfaf `all` again on the same revision: every shard comes from the result cache
 *   4. affected  — one realistic source file edited, testfaf `affected` on the new revision
 *   5. related   — the same edit, the runner's own related-tests mode (`vitest related`, `jest --findRelatedTests`)
 *
 * When the full run is not green, `affected` has no green run to start from and runs everything.
 * Two more numbers then show what the cache and the graph would do on a green suite:
 *   - green subset — `files` mode over every test file except those that failed, cold then warm
 *   - graph        — the tests the import graph picks for the edit, without running them
 *
 * Usage:
 *   bun run bench:real [--only vue-core,prettier] [--repeat 3] [--shards N] [--work-dir DIR] [--json out.json]
 *
 * Needs git, Node.js, and the repositories' package managers (pnpm, yarn) on PATH, e.g. via
 * `npx corepack enable --install-directory ~/.local/bin`.
 */
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { RunTestResponse } from "../src/schema.ts";
import { makeCoreServicesLayer } from "../src/server.ts";
import { DependencyGraph } from "../src/services/graph.ts";
import { TestOrchestrator } from "../src/services/orchestrator.ts";

interface RepoSpec {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly sha: string;
  readonly install: ReadonlyArray<string>;
  /** Named explicitly, so only this suite runs (see the notes on detection in the write-up). */
  readonly runner: "vitest" | "jest";
  /** The project's own full-suite command, covering the same test files testfaf runs. */
  readonly stock: ReadonlyArray<string>;
  /** The runner's own "tests related to this file" command. */
  readonly related: (file: string) => ReadonlyArray<string>;
  /** One source file, and the edit made to it. */
  readonly change: { readonly file: string; readonly describe: string; readonly edit: (src: string, n: number) => string };
}

/** Appends a harmless statement: new content, same behavior. */
const touch = (src: string, n: number) => `${src.trimEnd()}\n\n// testfaf bench edit ${n}\n`;

const REPOS: ReadonlyArray<RepoSpec> = [
  {
    id: "vue-core",
    label: "Vue 3 core (vitest)",
    url: "https://github.com/vuejs/core.git",
    sha: "c4718f17f1b168317f326c916419ca26696ffced",
    install: ["pnpm", "install", "--frozen-lockfile"],
    runner: "vitest",
    // The unit projects. testfaf leaves files under e2e/ to an E2E runner, so the two
    // e2e projects (one needs a browser) are left out on both sides.
    stock: ["node_modules/.bin/vitest", "run", "--project", "unit", "--project", "unit-gc", "--project", "unit-jsdom"],
    related: (file) => [
      "node_modules/.bin/vitest", "related", "--run", "--project", "unit", "--project", "unit-gc", "--project", "unit-jsdom", file,
    ],
    change: {
      file: "packages/compiler-core/src/transforms/vIf.ts",
      describe: "a line appended to the compiler's v-if transform",
      edit: touch,
    },
  },
  {
    id: "prettier",
    label: "Prettier (jest)",
    url: "https://github.com/prettier/prettier.git",
    sha: "505faaa05e184559a406a2adc8597c838d64c2d1",
    install: ["yarn", "install", "--immutable"],
    runner: "jest",
    stock: ["node_modules/.bin/jest"],
    related: (file) => ["node_modules/.bin/jest", "--findRelatedTests", file],
    change: {
      file: "src/language-js/print/ternary.js",
      describe: "a line appended to the JavaScript ternary printer",
      edit: touch,
    },
  },
];

const args = process.argv.slice(2);
const flagVal = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ONLY = flagVal("--only")?.split(",").filter(Boolean) ?? null;
const REPEAT = Number(flagVal("--repeat") ?? "3");
const SHARDS = Number(flagVal("--shards") ?? String(Os.cpus().length));
const WORK = Path.resolve(flagVal("--work-dir") ?? Path.join(import.meta.dir, "..", ".testfaf", "real-bench"));
const JSON_OUT = flagVal("--json");

const log = (msg: string) => console.error(`[bench:real] ${msg}`);

const sh = (cmd: ReadonlyArray<string>, cwd: string, env: Record<string, string> = {}) => {
  const started = performance.now();
  const res = Bun.spawnSync([...cmd], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  return {
    ms: Math.round(performance.now() - started),
    exitCode: res.exitCode,
    out: `${res.stdout.toString()}\n${res.stderr.toString()}`,
  };
};

const mustSh = (cmd: ReadonlyArray<string>, cwd: string) => {
  const res = sh(cmd, cwd);
  if (res.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed:\n${res.out.slice(-2000)}`);
  return res;
};

const median = (xs: ReadonlyArray<number>) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

/** Test counts from a vitest or jest summary. */
const stockCounts = (out: string) => {
  const line = [...out.matchAll(/^\s*Tests:?\s+(\d+ [^\n]+)$/gm)].at(-1)?.[1] ?? "";
  const files = [...out.matchAll(/^\s*(?:Test Files|Test Suites):?\s+([^\n]+)$/gm)].at(-1)?.[1] ?? "";
  return {
    passed: Number(line.match(/(\d+)\s+passed/)?.[1] ?? 0),
    failed: Number(line.match(/(\d+)\s+failed/)?.[1] ?? 0),
    files: Number(files.match(/\((\d+)\)|(\d+)\s+total/)?.slice(1).find(Boolean) ?? 0),
  };
};

const checkout = (spec: RepoSpec): string => {
  const dir = Path.join(WORK, spec.id);
  if (!Fs.existsSync(Path.join(dir, ".git"))) {
    log(`${spec.id}: cloning ${spec.url}@${spec.sha.slice(0, 10)}`);
    Fs.mkdirSync(dir, { recursive: true });
    mustSh(["git", "init", "-q"], dir);
    mustSh(["git", "remote", "add", "origin", spec.url], dir);
  }
  if (sh(["git", "rev-parse", "HEAD"], dir).out.trim().split("\n")[0] !== spec.sha) {
    mustSh(["git", "fetch", "-q", "--depth", "1", "origin", spec.sha], dir);
    mustSh(["git", "checkout", "-q", "--detach", spec.sha], dir);
  }
  if (!Fs.existsSync(Path.join(dir, "node_modules"))) {
    log(`${spec.id}: ${spec.install.join(" ")}`);
    mustSh(spec.install, dir);
  }
  return dir;
};

export interface RealRepoResult {
  readonly id: string;
  readonly label: string;
  readonly sha: string;
  readonly testFiles: number;
  readonly stock: { readonly ms: number; readonly runs: ReadonlyArray<number>; readonly passed: number; readonly failed: number };
  readonly upload: { readonly ms: number; readonly fileCount: number };
  readonly cold: { readonly firstMs: number; readonly ms: number; readonly runs: ReadonlyArray<number>; readonly passed: number; readonly failed: number; readonly shards: number; readonly ok: boolean };
  readonly warm: { readonly ms: number; readonly runs: ReadonlyArray<number>; readonly cachedShards: number; readonly shards: number };
  readonly affected: {
    readonly file: string;
    readonly describe: string;
    readonly ms: number;
    readonly runs: ReadonlyArray<number>;
    readonly selected: number;
    readonly reason: string;
    readonly passed: number;
    readonly ok: boolean;
  };
  readonly related: { readonly ms: number; readonly runs: ReadonlyArray<number>; readonly files: number; readonly passed: number };
  /** What the import graph picks for the edit, from a green start. */
  readonly graph: { readonly selected: number; readonly reason: string };
  /** Only when the full run failed: every test file except the failing ones, in `files` mode. */
  readonly greenSubset?: {
    readonly excluded: ReadonlyArray<string>;
    readonly files: number;
    readonly coldMs: number;
    readonly ok: boolean;
    readonly warmMs: number;
    readonly warmRuns: ReadonlyArray<number>;
    readonly cachedShards: number;
    readonly shards: number;
  };
}

/** Test files a runner reported as failing, e.g. `FAIL tests/a.test.js` or ` FAIL  |unit| a.spec.ts > x`. */
const failingFiles = (r: RunTestResponse): Array<string> => {
  const named = new Set<string>();
  for (const s of r.shards.filter((x) => !x.ok)) {
    for (const m of `${s.stdout}\n${s.stderr}`.matchAll(/^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+)/gm)) named.add(m[1]!);
  }
  return r.shards.flatMap((s) => s.files).filter((f) => named.has(f));
};

const benchRepo = async (spec: RepoSpec): Promise<RealRepoResult> => {
  const dir = checkout(spec);

  // 1. Stock full suite. The warm-up fills the runner's own transform cache, which both sides then share.
  log(`${spec.id}: stock warm-up: ${spec.stock.join(" ")}`);
  sh(spec.stock, dir);
  const stockRuns: Array<number> = [];
  let stockOut = "";
  for (let i = 0; i < REPEAT; i++) {
    const r = sh(spec.stock, dir);
    stockRuns.push(r.ms);
    stockOut = r.out;
    log(`${spec.id}: stock run ${i + 1}: ${r.ms} ms (exit ${r.exitCode})`);
  }
  const stock = { ms: median(stockRuns), runs: stockRuns, ...stockCounts(stockOut) };

  // 2-4. testfaf, with a data dir of its own so the first run starts from an empty result cache.
  const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), `testfaf-real-${spec.id}-`));
  const runtime = ManagedRuntime.make(makeCoreServicesLayer({ dataDir, defaultTimeoutMs: 600_000 }));
  const call = <A>(f: (o: typeof TestOrchestrator.Service) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(Effect.flatMap(TestOrchestrator, f) as Effect.Effect<A, never, never>);
  const pick = (allTests: ReadonlyArray<string>) =>
    runtime.runPromise(
      Effect.flatMap(DependencyGraph, (g) =>
        g.selectAffectedTests({ rootDir: dir, runner: spec.runner, allTests, changedFiles: [spec.change.file] }),
      ),
    );

  try {
    const uploaded = await call((o) => o.uploadTest({ sourceDir: dir, name: spec.id, runner: spec.runner }));
    log(`${spec.id}: uploaded ${uploaded.fileCount} files in ${uploaded.durationMs} ms, runner ${uploaded.detected.kind}, ${uploaded.detected.testFiles.length} test files`);
    const ws = uploaded.workspaceId;
    const run = (extra: { noCache?: boolean; revisionId?: string; mode?: "all" | "affected" | "files"; files?: Array<string> }) =>
      call((o) => o.runTest({ workspaceId: ws, shards: SHARDS, isolation: "process", ...extra }));
    const failures = (r: RunTestResponse) =>
      r.shards.filter((s) => !s.ok).map((s) => `shard ${s.shardIndex} exit ${s.exitCode}: ${s.files.slice(0, 3).join(", ")}\n${(s.stdout + s.stderr).slice(-1500)}`);

    const first = await run({});
    log(`${spec.id}: testfaf cold (first): ${first.wallTimeMs} ms, ok=${first.ok}, ${first.passed} passed, ${first.failed} failed`);
    if (!first.ok) for (const f of failures(first)) log(f);
    const coldRuns: Array<number> = [first.wallTimeMs];
    for (let i = 1; i < REPEAT; i++) {
      const r = await run({ noCache: true });
      coldRuns.push(r.wallTimeMs);
      log(`${spec.id}: testfaf cold (noCache) run ${i + 1}: ${r.wallTimeMs} ms`);
    }

    const warmRuns: Array<number> = [];
    let warm: RunTestResponse = first;
    for (let i = 0; i < REPEAT; i++) {
      warm = await run({});
      warmRuns.push(warm.wallTimeMs);
      log(`${spec.id}: testfaf warm run ${i + 1}: ${warm.wallTimeMs} ms, ${warm.cachedShards}/${warm.shards.length} shards cached`);
    }

    let greenSubset: RealRepoResult["greenSubset"];
    if (!first.ok) {
      const excluded = failingFiles(first);
      const files = uploaded.detected.testFiles.filter((f) => !excluded.includes(f));
      log(`${spec.id}: green subset: ${files.length} files, leaving out ${excluded.join(", ")}`);
      const cold = await run({ mode: "files", files });
      log(`${spec.id}: green subset cold: ${cold.wallTimeMs} ms, ok=${cold.ok}`);
      const warmSubRuns: Array<number> = [];
      let last = cold;
      for (let i = 0; i < REPEAT; i++) {
        last = await run({ mode: "files", files });
        warmSubRuns.push(last.wallTimeMs);
        log(`${spec.id}: green subset warm run ${i + 1}: ${last.wallTimeMs} ms, ${last.cachedShards}/${last.shards.length} shards cached`);
      }
      greenSubset = {
        excluded,
        files: files.length,
        coldMs: cold.wallTimeMs,
        ok: cold.ok,
        warmMs: median(warmSubRuns),
        warmRuns: warmSubRuns,
        cachedShards: last.cachedShards,
        shards: last.shards.length,
      };
    }

    const graph = await pick(uploaded.detected.testFiles);
    log(`${spec.id}: graph picks ${graph.selected.length}/${uploaded.detected.testFiles.length} for ${spec.change.file}: ${graph.reason}`);

    // 4. One edited file, a new revision each time, `affected` against the green base revision.
    const original = Fs.readFileSync(Path.join(dir, spec.change.file), "utf-8");
    const affectedRuns: Array<number> = [];
    let affected: RunTestResponse | undefined;
    for (let i = 0; i < REPEAT; i++) {
      const modified = await call((o) =>
        o.modifyTest({
          workspaceId: ws,
          baseRevisionId: uploaded.revisionId,
          files: { [spec.change.file]: spec.change.edit(original, i + 1) },
        }),
      );
      affected = await run({ revisionId: modified.revisionId, mode: "affected" });
      affectedRuns.push(affected.wallTimeMs);
      log(`${spec.id}: testfaf affected run ${i + 1}: ${affected.wallTimeMs} ms, ${affected.totalTestsSelected}/${affected.totalTestsInRepo} test files (${affected.selection.reason})`);
      if (!affected.ok) for (const f of failures(affected)) log(f);
    }

    // 5. The runner's own related-tests mode, on the same edit made in the checkout.
    const relatedRuns: Array<number> = [];
    let relatedOut = "";
    const abs = Path.join(dir, spec.change.file);
    try {
      for (let i = 0; i < REPEAT; i++) {
        Fs.writeFileSync(abs, spec.change.edit(original, i + 1));
        const r = sh(spec.related(spec.change.file), dir);
        relatedRuns.push(r.ms);
        relatedOut = r.out;
        log(`${spec.id}: stock related run ${i + 1}: ${r.ms} ms (exit ${r.exitCode})`);
        if (r.exitCode !== 0) log([...r.out.matchAll(/^.*(?:FAIL|✗|×).*$/gm)].map((m) => m[0]).slice(0, 10).join("\n"));
      }
    } finally {
      Fs.writeFileSync(abs, original);
    }
    const rel = stockCounts(relatedOut);

    return {
      id: spec.id,
      label: spec.label,
      sha: spec.sha,
      testFiles: uploaded.detected.testFiles.length,
      stock: { ms: stock.ms, runs: stock.runs, passed: stock.passed, failed: stock.failed },
      upload: { ms: uploaded.durationMs, fileCount: uploaded.fileCount },
      cold: {
        firstMs: first.wallTimeMs,
        ms: median(coldRuns),
        runs: coldRuns,
        passed: first.passed,
        failed: first.failed,
        shards: first.shards.length,
        ok: first.ok,
      },
      warm: { ms: median(warmRuns), runs: warmRuns, cachedShards: warm.cachedShards, shards: warm.shards.length },
      affected: {
        file: spec.change.file,
        describe: spec.change.describe,
        ms: median(affectedRuns),
        runs: affectedRuns,
        selected: affected!.totalTestsSelected,
        reason: affected!.selection.reason,
        passed: affected!.passed,
        ok: affected!.ok,
      },
      related: { ms: median(relatedRuns), runs: relatedRuns, files: rel.files, passed: rel.passed },
      graph: { selected: graph.selected.length, reason: graph.reason },
      ...(greenSubset ? { greenSubset } : {}),
    };
  } finally {
    await runtime.dispose();
    Fs.rmSync(dataDir, { recursive: true, force: true });
  }
};

const fmt = (ms: number) => (ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${ms.toLocaleString("en-US")} ms`);

const main = async () => {
  Fs.mkdirSync(WORK, { recursive: true });
  const cpu = Os.cpus()[0]?.model.replace(/\s+/g, " ").trim() ?? "unknown CPU";
  const hw = `${Os.cpus().length} threads (${cpu}), ${Math.round(Os.totalmem() / 2 ** 30)} GB RAM, Linux ${Os.release().split(".").slice(0, 2).join(".")}, Node ${process.versions.node}, Bun ${Bun.version}`;
  log(`hardware: ${hw}`);
  log(`shards: ${SHARDS}, repeat: ${REPEAT}, work dir: ${WORK}`);

  const results: Array<RealRepoResult> = [];
  for (const spec of REPOS) {
    if (ONLY && !ONLY.includes(spec.id)) continue;
    results.push(await benchRepo(spec));
  }

  console.log(`\nHardware: ${hw}; testfaf \`process\` isolation, ${SHARDS} shards; medians of ${REPEAT} runs.\n`);
  console.log("| Repo | Test files / tests | Stock full suite | testfaf cold | testfaf warm cache | One-file change: stock related | One-file change: testfaf `affected` |");
  console.log("|---|---:|---:|---:|---:|---:|---:|");
  for (const r of results) {
    console.log(
      `| ${r.label} | ${r.testFiles} / ${r.stock.passed.toLocaleString("en-US")} | ${fmt(r.stock.ms)} | ${fmt(r.cold.ms)} | ${fmt(r.warm.ms)} | ${fmt(r.related.ms)} | ${fmt(r.affected.ms)} (${r.affected.selected}/${r.testFiles} files) |`,
    );
  }
  for (const r of results) {
    console.log(`\n${r.label}: graph picks ${r.graph.selected}/${r.testFiles} test files for ${r.affected.file} (${r.graph.reason}).`);
    if (!r.cold.ok) console.log(`${r.label}: full run not green (${r.cold.failed} failed), so \`affected\` had no green run to start from.`);
    const g = r.greenSubset;
    if (g) {
      console.log(
        `${r.label}: green subset (${g.files} files, without ${g.excluded.join(", ")}): cold ${fmt(g.coldMs)}, warm ${fmt(g.warmMs)} (${g.cachedShards}/${g.shards} shards cached).`,
      );
    }
  }
  if (JSON_OUT) Fs.writeFileSync(JSON_OUT, JSON.stringify({ hardware: hw, shards: SHARDS, repeat: REPEAT, results }, null, 2));
};

await main();
