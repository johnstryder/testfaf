/** Lanes that need no account: testfaf (in-process HTTP API), `vitest --changed`, and plain vitest. */
import * as Fs from "node:fs";
import * as Path from "node:path";
import { makeWebHandler } from "../../../src/server.ts";
import type { SendCodeDiffResponse, UploadTestResponse } from "../../../src/schema.ts";
import { UNIT_ARGS } from "../config.ts";
import { parseVitestJson, type IterationResult } from "../lib.ts";
import { applyDiff, resetTree, sh, vitestBin } from "../prepare.ts";
import type { Lane, LaneContext } from "./types.ts";

const runVitest = (ctx: LaneContext, extra: ReadonlyArray<string>): IterationResult => {
  const { repoDir } = ctx.tree;
  const report = Path.join(ctx.scratchDir, `vitest-${Date.now()}.json`);
  const res = sh([vitestBin(repoDir), ...UNIT_ARGS, ...extra, "--reporter=json", `--outputFile=${report}`], repoDir);
  if (!Fs.existsSync(report)) {
    return { ok: false, wallMs: res.ms, billedMs: res.ms, filesExecuted: [], testsExecuted: 0, failedTests: null, note: res.stderr.slice(-300) };
  }
  const summary = parseVitestJson(Fs.readFileSync(report, "utf-8"), repoDir);
  Fs.rmSync(report, { force: true });
  return {
    ok: res.code === 0 && summary.ok,
    wallMs: res.ms,
    billedMs: res.ms,
    filesExecuted: summary.files,
    testsExecuted: summary.tests,
    failedTests: summary.failed,
  };
};

const vitestLane = (id: "vitest-full" | "vitest-changed", label: string, extra: ReadonlyArray<string>): Lane => ({
  id,
  label,
  missing: () => [],
  warm: async (ctx) => {
    // One untimed full run fills Vite's transform and dependency caches.
    resetTree(ctx.tree.repoDir);
    runVitest(ctx, []);
  },
  iterate: async (ctx, scenario) => {
    resetTree(ctx.tree.repoDir);
    applyDiff(ctx.tree.repoDir, scenario.diffPath);
    try {
      return runVitest(ctx, extra);
    } finally {
      resetTree(ctx.tree.repoDir);
    }
  },
});

/** Control: no selection at all. Every other lane is read against this one. */
export const vitestFullLane = vitestLane("vitest-full", "vitest run (no selection)", []);

/** The diff is left uncommitted, so `--changed` (no ref) selects against exactly that change. */
export const vitestChangedLane = vitestLane("vitest-changed", "vitest --changed", ["--changed"]);

type WebHandler = ReturnType<typeof makeWebHandler>;

const post = async <T>(web: WebHandler, path: string, body: unknown): Promise<T> => {
  const res = await web.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const json = (await res.json()) as T;
  if (!res.ok) throw new Error(`${path} failed (${res.status}): ${JSON.stringify(json).slice(0, 500)}`);
  return json;
};

/**
 * testfaf through its HTTP API, in process. Each repetition starts from an empty data dir so a
 * shard cached by the previous repetition's diff cannot answer this one: warm means "the base
 * has run", never "this exact change has run".
 */
export const testfafLane: Lane = {
  id: "testfaf",
  label: "testfaf send_code_diff (affected)",
  missing: () => [],
  warm: async () => {},
  iterate: async (ctx, scenario, rep) => {
    const { repoDir } = ctx.tree;
    resetTree(repoDir);
    const dataDir = Path.join(ctx.scratchDir, `testfaf-${scenario.id}-${rep}`);
    Fs.rmSync(dataDir, { recursive: true, force: true });
    const web = makeWebHandler({ dataDir });
    try {
      const upload = await post<UploadTestResponse>(web, "/v0/upload_test", { name: "vue-core", sourceDir: repoDir });
      await post(web, "/v0/run_test", { workspaceId: upload.workspaceId, mode: "all" });
      const diff = Fs.readFileSync(scenario.diffPath, "utf-8");
      const started = performance.now();
      const res = await post<SendCodeDiffResponse>(web, "/v0/send_code_diff", {
        workspaceId: upload.workspaceId,
        diff,
        mode: "affected",
      });
      const wallMs = performance.now() - started;
      // A cached shard answered without running: its files count as skipped.
      const ran = res.run.shards.filter((s) => !s.cached);
      return {
        ok: res.ok,
        wallMs,
        billedMs: wallMs,
        filesExecuted: ran.flatMap((s) => s.files),
        testsExecuted: ran.reduce((n, s) => n + s.passed + s.failed, 0),
        failedTests: res.run.failed,
        note: `selection: ${res.run.selection.coverage} (${res.run.selection.reason})`,
      };
    } finally {
      await web.dispose();
      Fs.rmSync(dataDir, { recursive: true, force: true });
    }
  },
};
