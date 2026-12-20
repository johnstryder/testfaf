import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestfafConfig } from "../config.ts";
import {
  InvalidInputError,
  type InvalidPathError,
  type PatchApplyError,
  type RevisionNotFound,
  SandboxError,
  type SnapshotStoreError,
  type WorkspaceNotFound,
} from "../errors.ts";
import { SandboxBackend } from "../sandbox/backend.ts";
import type {
  DetectedRunner,
  DetectedSuite,
  IsolationMode,
  ModifyTestRequest,
  ModifyTestResponse,
  MutantResult,
  MutateDiffRequest,
  MutateDiffResponse,
  MutatedHunk,
  MutationOperator,
  RunMode,
  RunTestRequest,
  RunTestResponse,
  Selection,
  SendCodeDiffRequest,
  SendCodeDiffResponse,
  ShardResult,
  SuiteRunResult,
  UploadTestRequest,
  UploadTestResponse,
} from "../schema.ts";
import { ResultCache } from "./cache.ts";
import { matchedNoTests, parseFileTimings, RunnerDetector } from "./detector.ts";
import { FileDurations } from "./durations.ts";
import { linkedFingerprint } from "./fingerprint.ts";
import { DependencyGraph } from "./graph.ts";
import {
  applyMutant,
  candidateMutants,
  changedLines,
  loaderFor,
  type MutantCandidate,
  spreadSample,
  toHunks,
  vetMutants,
} from "./mutate.ts";
import { imbalanceOf, planShards } from "./shard-balance.ts";
import { cloneDirFast, type RevisionRecord, SnapshotStore } from "./snapshot-store.ts";

export interface TestOrchestratorService {
  readonly uploadTest: (
    req: UploadTestRequest,
  ) => Effect.Effect<
    UploadTestResponse,
    InvalidInputError | InvalidPathError | SnapshotStoreError
  >;

  readonly modifyTest: (
    req: ModifyTestRequest,
  ) => Effect.Effect<
    ModifyTestResponse,
    | WorkspaceNotFound
    | RevisionNotFound
    | InvalidInputError
    | InvalidPathError
    | PatchApplyError
    | SnapshotStoreError
  >;

  readonly runTest: (
    req: RunTestRequest,
  ) => Effect.Effect<
    RunTestResponse,
    WorkspaceNotFound | RevisionNotFound | SandboxError
  >;

  /** Apply a unified diff onto a new revision, then run the tests it can affect. */
  readonly sendCodeDiff: (
    req: SendCodeDiffRequest,
  ) => Effect.Effect<
    SendCodeDiffResponse,
    | WorkspaceNotFound
    | RevisionNotFound
    | InvalidInputError
    | InvalidPathError
    | PatchApplyError
    | SnapshotStoreError
    | SandboxError
  >;

  /**
   * Mutate the lines a revision changed, run each mutant against the whole suite in a fork of
   * the revision, and report the mutation score and surviving mutants per changed hunk.
   */
  readonly mutateDiff: (
    req: MutateDiffRequest,
  ) => Effect.Effect<
    MutateDiffResponse,
    WorkspaceNotFound | RevisionNotFound | InvalidInputError | SandboxError
  >;
}

export class TestOrchestrator extends Context.Service<
  TestOrchestrator,
  TestOrchestratorService
>()("TestOrchestrator") {}

/**
 * The suites a run covers, primary first. A whole-workspace run covers every detected suite, so
 * an E2E or second-language suite is not skipped for not being the primary. A suite whose test
 * files an earlier suite already owns (vitest and bun over the same files) is left out, since
 * only one runner can run them. A chosen runner, or a list of files, runs that one suite.
 */
export const suitesToRun = (
  detected: DetectedRunner,
  mode: RunMode,
  runnerGiven: boolean,
): Array<DetectedSuite> => {
  const picked: Array<DetectedSuite> = [detected];
  if (mode === "files" || runnerGiven || detected.chosen) return picked;
  const owned = new Set(detected.testFiles);
  for (const suite of detected.suites) {
    if (suite.kind === detected.kind || suite.testFiles.length === 0) continue;
    if (suite.testFiles.some((f) => owned.has(f))) continue;
    for (const f of suite.testFiles) owned.add(f);
    picked.push(suite);
  }
  return picked;
};

const DEFAULT_MAX_MUTANTS = 200;
const ALL_OPERATORS: ReadonlyArray<MutationOperator> = [
  "relational",
  "equality",
  "arithmetic",
  "logical",
  "literal",
  "statement",
];
/** Test files the detector may not list, such as helpers beside the tests. */
const TEST_PATH = /(^|\/)(__tests__|__mocks__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export const TestOrchestratorLive = Layer.effect(
  TestOrchestrator,
  Effect.gen(function* () {
    const cfg = yield* TestfafConfig;
    const store = yield* SnapshotStore;
    const detector = yield* RunnerDetector;
    const graph = yield* DependencyGraph;
    const cache = yield* ResultCache;
    const sandbox = yield* SandboxBackend;
    const durations = yield* FileDurations;

    /**
     * Splits a suite's files into shards: the frozen split of this `repoId` + runner + shard
     * count, repacked with LPT from past per-file durations only when it is too uneven (see
     * `planShards`) and not already cached whole. The split is remembered, so asking again
     * keeps every shard's cache key.
     */
    const partitionIntoShards = (
      repoId: string,
      runner: DetectedSuite["kind"],
      files: ReadonlyArray<string>,
      requestedShards: number,
      isCached: (shardFiles: ReadonlyArray<string>) => Effect.Effect<boolean>,
    ): Effect.Effect<Array<Array<string>>> =>
      Effect.gen(function* () {
        const unique = [...new Set(files)];
        if (unique.length === 0) return [];
        const count = Math.max(1, Math.min(requestedShards, unique.length));
        const plan = planShards({
          files: unique,
          count,
          estimates: yield* durations.estimates(repoId, runner, unique),
          layout: yield* durations.layout(repoId, runner, count),
        });
        const keepFrozen =
          plan.repacked &&
          plan.frozen.length === plan.buckets.length &&
          JSON.stringify(plan.frozen) !== JSON.stringify(plan.buckets) &&
          (yield* Effect.forEach(plan.frozen, isCached)).every(Boolean);
        const buckets = keepFrozen ? plan.frozen : plan.buckets;
        yield* durations.saveLayout(repoId, runner, buckets);
        return buckets;
      });

    /**
     * Runs one suite of a revision: picks its tests, runs them in shards, records green.
     * `runStart` is `performance.now()` when the `run_test` call began; shard phases count from it.
     */
    const pickAndRun = (
      runStart: number,
      repoId: string,
      rev: RevisionRecord,
      suite: DetectedSuite,
      req: RunTestRequest,
      mode: RunMode,
      isolation: IsolationMode,
      timeoutMs: number,
    ): Effect.Effect<{ result: SuiteRunResult; selected: Array<string> }, SandboxError> =>
      Effect.gen(function* () {
          const runner = suite.kind;
          const allTests = suite.testFiles;

          let selectedTests: Array<string>;
          let selection: Selection;
          /** Every test passed before, and this run covers all that could have changed since. */
          let provenBefore = false;
          if (mode === "files") {
            selectedTests = req.files ? [...req.files] : [];
            selection = { coverage: "files", reason: `Running the ${selectedTests.length} file(s) named` };
          } else if (mode === "affected") {
            const changedFiles = yield* store.changesSinceGreen(rev, runner);
            provenBefore = changedFiles !== null && allTests.length > 0;
            if (changedFiles) {
              const sel = yield* graph.selectAffectedTests({
                rootDir: rev.rootDir,
                runner,
                allTests,
                changedFiles,
              });
              // A test that escaped an earlier selection is run again until a run is green, so
              // the same blind spot cannot report the same red revision green twice.
              const picked = new Set(sel.selected);
              const escaped = yield* store.escapedSinceGreen(rev, runner);
              const readded = escaped.filter((f) => !picked.has(f) && allTests.includes(f));
              for (const f of readded) picked.add(f);
              selectedTests = allTests.filter((f) => picked.has(f));
              selection = {
                coverage:
                  changedFiles.length === 0
                    ? "unchanged"
                    : selectedTests.length === allTests.length
                      ? "full"
                      : "graph",
                reason:
                  readded.length > 0
                    ? `${sel.reason}, plus ${readded.length} test(s) that escaped an earlier selection`
                    : sel.reason,
              };
            } else {
              selectedTests = [...allTests];
              selection = { coverage: "full", reason: `No green run of ${runner} yet; running all tests` };
            }
          } else {
            selectedTests = [...allTests];
            selection = { coverage: "full", reason: "Mode all; running all tests" };
          }

          // Only an unfiltered run of every test proves a revision green, for this runner.
          const provesGreen = mode !== "files" && req.filter === undefined;

          // A C++ project is built before its tests run, and code that does not build is never
          // green, so it is not passed over when none of its files look like tests.
          const buildsAll =
            (runner === "ctest" || runner === "gtest") && mode !== "files" && allTests.length === 0;

          if (selectedTests.length === 0 && !buildsAll) {
            // Nothing needed to run, so what was proven before still holds.
            // A filtered run, or one with another runner, would not have proven it, so it proves nothing now.
            const stillGreen = provenBefore && provesGreen;
            if (stillGreen) yield* store.markGreen(rev, runner);
            const result: SuiteRunResult = {
              runner,
              ok: stillGreen,
              ...(stillGreen
                ? {}
                : {
                    message:
                      mode === "files"
                        ? "No tests ran: the list of files is empty."
                        : provenBefore
                          ? "No tests ran: nothing changed since the last green run, which only an unfiltered run of the workspace's own runner can rely on."
                          : `No tests ran: found no test files for ${runner}.`,
                  }),
              passed: 0,
              failed: 0,
              skipped: 0,
              totalTestsSelected: 0,
              totalTestsInRepo: allTests.length,
              selection,
              cachedShards: 0,
              executedShards: 0,
              summedShardMs: 0,
              shards: [],
            };
            return { selected: selectedTests, result };
          }

          const desiredShards = suite.supportsSharding
            ? Math.max(
                1,
                Math.min(
                  req.shards ?? cfg.maxConcurrency,
                  cfg.maxConcurrency,
                  selectedTests.length,
                ),
              )
            : 1;

          const allFiles = mode !== "files";
          // `null` when a linked folder could not be fully read: run, and remember nothing.
          const linked = yield* Effect.tryPromise(() => linkedFingerprint(rev.rootDir)).pipe(
            Effect.orElseSucceed(() => null),
          );
          const useCache = !req.noCache && linked !== null;
          // A boundary test may reach an app outside the workspace, which the snapshot hash does
          // not cover: its pass is reused only for the same `externalRef`.
          const boundary = new Set(
            useCache ? yield* graph.boundaryTests({ rootDir: rev.rootDir, runner, allTests }) : [],
          );
          const isCacheable = (files: ReadonlyArray<string>) =>
            useCache && (req.externalRef !== undefined || !files.some((f) => boundary.has(f)));
          const keyOf = (files: ReadonlyArray<string>, partition?: string) => {
            const crosses = files.some((f) => boundary.has(f));
            return cache.computeKey({
              snapshotHash: rev.snapshotHash,
              linked: linked ?? "",
              runner,
              files,
              ...(req.filter !== undefined ? { filter: req.filter } : {}),
              isolation,
              allFiles,
              ...(partition !== undefined ? { partition } : {}),
              ...(crosses && req.externalRef !== undefined ? { externalRef: req.externalRef } : {}),
            });
          };

          // nextest splits the tests itself, so every shard gets the same files.
          const splitsItself = runner === "cargo-nextest";
          const buckets =
            splitsItself
              ? Array.from({ length: desiredShards }, () => selectedTests)
              : buildsAll
                ? [[]]
                : yield* partitionIntoShards(repoId, runner, selectedTests, desiredShards, (files) =>
                    isCacheable(files)
                      ? cache.get(keyOf(files)).pipe(Effect.map((hit) => hit !== null))
                      : Effect.succeed(false),
                  );

          const sinceStart = (t: number) => Math.round(t - runStart);

          const shardRuns = yield* Effect.forEach(
            buckets,
            (shardFiles, shardIndex) =>
              Effect.gen(function* () {
                const dispatched = performance.now();
                const cacheable = isCacheable(shardFiles);
                const cacheKey = keyOf(
                  shardFiles,
                  splitsItself ? `${shardIndex + 1}/${buckets.length}` : undefined,
                );

                if (cacheable) {
                  const hit = yield* cache.get(cacheKey);
                  if (hit) {
                    // The phases stored with the hit belong to the run that made it.
                    const { readyAt: _r, workStartAt: _w, cachedFromMs: _c, ...stored } = hit;
                    const result: ShardResult = {
                      ...stored,
                      shardIndex,
                      shardCount: buckets.length,
                      cached: true,
                      durationMs: 0,
                      cachedFromMs: hit.durationMs,
                      dispatchedAt: sinceStart(dispatched),
                      endAt: sinceStart(performance.now()),
                    };
                    return { result, timings: {} };
                  }
                }

                const { cmd, env } = detector.buildShardCommand({
                  rootDir: rev.rootDir,
                  runner,
                  files: shardFiles,
                  ...(req.filter !== undefined ? { filter: req.filter } : {}),
                  shardIndex,
                  shardCount: buckets.length,
                  allFiles,
                  jobs: Math.min(req.shards ?? cfg.maxConcurrency, cfg.maxConcurrency),
                });

                const exec = yield* sandbox.execute({
                  rootDir: rev.rootDir,
                  cmd,
                  env,
                  isolation,
                  timeoutMs,
                  shardFiles,
                  shardIndex,
                });

                const ended = performance.now();
                const timings = parseFileTimings(runner, exec.stdout, exec.stderr, shardFiles);
                const testWorkMs = Object.values(timings).reduce((a, b) => a + b, 0);
                const ready = exec.readyAt !== undefined ? Math.min(Math.max(exec.readyAt, dispatched), ended) : undefined;
                // Test work is what the runner timed; everything before it in the shard is startup.
                const workStart =
                  Object.keys(timings).length > 0 ? Math.max(ready ?? dispatched, ended - testWorkMs) : undefined;

                const noMatch = matchedNoTests(runner, `${exec.stdout}\n${exec.stderr}`, exec.exitCode);
                const counts = noMatch
                  ? { passed: 0, failed: 0, skipped: 0 }
                  : detector.parseOutput(runner, exec.stdout, exec.stderr, exec.exitCode);

                const result: ShardResult = {
                  shardIndex,
                  shardCount: buckets.length,
                  files: shardFiles,
                  ok: exec.exitCode === 0 || noMatch,
                  exitCode: exec.exitCode,
                  cached: false,
                  cacheKey,
                  passed: counts.passed,
                  failed: counts.failed,
                  skipped: counts.skipped,
                  durationMs: exec.durationMs,
                  isolation,
                  stdout: exec.stdout,
                  stderr: exec.stderr,
                  dispatchedAt: sinceStart(dispatched),
                  ...(ready !== undefined ? { readyAt: sinceStart(ready) } : {}),
                  ...(workStart !== undefined ? { workStartAt: sinceStart(workStart) } : {}),
                  endAt: sinceStart(ended),
                };

                // Only passes are remembered, so a flaky failure can clear on the next run.
                if (result.ok && cacheable && !exec.timedOut) {
                  yield* cache.put(cacheKey, result);
                }

                // A filtered run times only some of a file's tests, which says nothing about the file.
                if (req.filter === undefined && !exec.timedOut && Object.keys(timings).length > 0) {
                  yield* durations.record(repoId, runner, timings);
                }

                return { result, timings };
              }),
            { concurrency: desiredShards },
          );
          const shardResults = shardRuns.map((r) => r.result);
          const executed = shardRuns.filter((r) => !r.result.cached);
          const imbalance = imbalanceOf(
            executed.map((r) => r.result.endAt - r.result.dispatchedAt),
            Object.assign({}, ...executed.map((r) => r.timings)),
          );

          const passed = shardResults.reduce((a, s) => a + s.passed, 0);
          const failed = shardResults.reduce((a, s) => a + s.failed, 0);
          const skipped = shardResults.reduce((a, s) => a + s.skipped, 0);
          const cachedShards = shardResults.filter((s) => s.cached).length;
          const executedShards = shardResults.length - cachedShards;
          const summedShardMs = shardResults.reduce(
            (a, s) => a + s.durationMs,
            0,
          );
          // Skipped tests did not run. Tests were selected, so something changed since the last
          // green run: a run in which none of them ran proves nothing about the change.
          const noneRan = shardResults.every((s) => s.ok) && passed + failed === 0;
          const ok = shardResults.every((s) => s.ok) && !noneRan;
          if (ok && provesGreen) yield* store.markGreen(rev, runner);
          // A failed full run proves the revision red, whatever an earlier selection said.
          if (!ok && provesGreen && mode === "all") yield* store.unmarkGreen(rev, runner);

          const result: SuiteRunResult = {
            runner,
            ok,
            ...(noneRan
              ? {
                  message:
                    skipped > 0 && req.filter === undefined
                      ? "No tests ran: every test was skipped."
                      : req.filter !== undefined
                        ? `No tests ran: no test matches the filter "${req.filter}".`
                        : "No tests ran: the test files contain no tests.",
                }
              : {}),
            passed,
            failed,
            skipped,
            totalTestsSelected: selectedTests.length,
            totalTestsInRepo: allTests.length,
            selection,
            cachedShards,
            executedShards,
            summedShardMs,
            shards: shardResults,
            ...(imbalance !== undefined ? { imbalance } : {}),
          };
          return { selected: selectedTests, result };
      });

    /**
     * Runs one suite and logs it in `runs`. A failing unfiltered `all` run checks the last green
     * `affected` run of the same revision: a failing shard holding a file that run skipped means
     * the selection let a regression through.
     */
    const runSuite = (
      runStart: number,
      repoId: string,
      runId: string,
      rev: RevisionRecord,
      suite: DetectedSuite,
      req: RunTestRequest,
      mode: RunMode,
      isolation: IsolationMode,
      timeoutMs: number,
    ): Effect.Effect<SuiteRunResult, SandboxError> =>
      Effect.gen(function* () {
        const startedAt = new Date().toISOString();
        const { result: run, selected } = yield* pickAndRun(runStart, repoId, rev, suite, req, mode, isolation, timeoutMs);
        const filtered = req.filter !== undefined;

        let result: SuiteRunResult = run;
        if (mode === "all" && !filtered && !run.ok) {
          const green = yield* store.lastGreenAffectedRun(rev.revisionId, suite.kind);
          if (green) {
            const picked = new Set(green.selected);
            const failing = new Set(run.shards.filter((s) => !s.ok).flatMap((s) => s.files));
            const files = suite.testFiles.filter((f) => !picked.has(f) && failing.has(f));
            if (files.length > 0) result = { ...run, escape: { affectedRunId: green.runId, files } };
          }
        }

        yield* store.recordRun({
          runId,
          workspaceId: rev.workspaceId,
          revisionId: rev.revisionId,
          snapshotHash: rev.snapshotHash,
          runner: suite.kind,
          mode,
          isolation,
          filtered,
          ok: result.ok,
          coverage: result.selection.coverage,
          reason: result.selection.reason,
          selected,
          escaped: result.escape?.files ?? [],
          totalTests: result.totalTestsInRepo,
          passed: result.passed,
          failed: result.failed,
          skipped: result.skipped,
          startedAt,
          finishedAt: new Date().toISOString(),
        });
        return result;
      });

    /**
     * Mutates the changed lines of a revision and runs every mutant against the whole suite.
     *
     * Fan-out: one fork of the revision per worker slot, made once (`cloneDirFast` hardlinks, so
     * a fork costs a directory walk, not a copy). For each mutant a slot swaps in the mutated
     * file, runs every suite until one fails, and links the original back. A mutant never sees
     * another's edit, and N mutants cost `slots` forks, not N.
     */
    const mutateDiff = (
      req: MutateDiffRequest,
    ): Effect.Effect<
      MutateDiffResponse,
      WorkspaceNotFound | RevisionNotFound | InvalidInputError | SandboxError
    > =>
      Effect.gen(function* () {
        const startedAt = performance.now();
        const invalid = (message: string) => Effect.fail(new InvalidInputError({ message }));
        const maxMutants = req.maxMutants ?? DEFAULT_MAX_MUTANTS;
        if (!Number.isInteger(maxMutants) || maxMutants < 1) {
          return yield* invalid("mutate_diff `maxMutants` must be a positive integer");
        }
        if (req.minScore !== undefined && !(req.minScore >= 0 && req.minScore <= 1)) {
          return yield* invalid("mutate_diff `minScore` must be between 0 and 1");
        }
        if (req.concurrency !== undefined && !(Number.isInteger(req.concurrency) && req.concurrency >= 1)) {
          return yield* invalid("mutate_diff `concurrency` must be a positive integer");
        }

        const rev = yield* store.getRevision(req.workspaceId, req.revisionId);
        const againstId = req.againstRevisionId ?? rev.parentRevisionId;
        if (againstId === null) {
          return yield* invalid(
            "mutate_diff needs a diff: this revision has no parent, so pass `againstRevisionId` or mutate a later revision",
          );
        }
        const against = yield* store.getRevision(req.workspaceId, againstId);

        // Every file changed on the way from `against` to `rev`.
        const changed = new Set<string>();
        let walk: RevisionRecord = rev;
        while (walk.revisionId !== against.revisionId) {
          for (const f of walk.changedFiles) changed.add(f);
          if (walk.parentRevisionId === null) {
            return yield* invalid(
              `mutate_diff: revision ${against.revisionId} is not an ancestor of ${rev.revisionId}`,
            );
          }
          walk = yield* store.getRevision(req.workspaceId, walk.parentRevisionId);
        }

        const operators = new Set<MutationOperator>(req.operators ?? ALL_OPERATORS);
        const testFiles = new Set([
          ...rev.detected.testFiles,
          ...rev.detected.suites.flatMap((s) => s.testFiles),
        ]);
        const skippedFiles: Array<{ file: string; reason: string }> = [];
        const fileHunks: Array<{ file: string; hunks: Array<[number, number]> }> = [];
        const sources = new Map<string, string>();
        let generated: Array<MutantCandidate & { file: string }> = [];
        let droppedInvalid = 0;
        let droppedEquivalent = 0;

        for (const file of [...changed].sort()) {
          const abs = Path.join(rev.rootDir, file);
          const loader = loaderFor(file);
          if (!Fs.existsSync(abs)) skippedFiles.push({ file, reason: "deleted" });
          else if (testFiles.has(file) || TEST_PATH.test(file)) skippedFiles.push({ file, reason: "test file" });
          else if (loader === null) skippedFiles.push({ file, reason: "not JS/TS source" });
          else {
            const after = Fs.readFileSync(abs, "utf8");
            const beforePath = Path.join(against.rootDir, file);
            const before = Fs.existsSync(beforePath) ? Fs.readFileSync(beforePath, "utf8") : null;
            const lines = changedLines(before, after);
            if (lines.length === 0) continue;
            fileHunks.push({ file, hunks: toHunks(lines) });
            sources.set(file, after);
            const vetted = vetMutants(after, loader, candidateMutants(after, new Set(lines), operators));
            droppedInvalid += vetted.invalid;
            droppedEquivalent += vetted.equivalent;
            generated = generated.concat(vetted.mutants.map((m) => ({ ...m, file })));
          }
        }

        const selected = spreadSample(generated, maxMutants);
        const suites = suitesToRun(rev.detected, "all", false);
        const isolation: IsolationMode = req.isolation ?? cfg.defaultIsolation;

        const report = (
          results: ReadonlyArray<MutantResult>,
          extra: { ok?: boolean; message?: string; baselineMs: number; forkMs: number },
        ): MutateDiffResponse => {
          const caught = (r: MutantResult) => r.status !== "survived";
          const killed = results.filter((r) => r.status === "killed").length;
          const timedOut = results.filter((r) => r.status === "timeout").length;
          const survived = results.length - killed - timedOut;
          const score = results.length === 0 ? null : (killed + timedOut) / results.length;
          const hunks: Array<MutatedHunk> = fileHunks.flatMap(({ file, hunks }) =>
            hunks.map(([startLine, endLine]) => {
              const mine = results.filter((r) => r.file === file && r.line >= startLine && r.line <= endLine);
              const k = mine.filter(caught).length;
              return {
                file,
                startLine,
                endLine,
                mutants: mine.length,
                killed: k,
                survived: mine.length - k,
                score: mine.length === 0 ? null : k / mine.length,
                survivors: mine.filter((r) => !caught(r)),
              };
            }),
          );
          const belowMin = req.minScore !== undefined && score !== null && score < req.minScore;
          const message =
            extra.message ??
            (belowMin
              ? `Mutation score ${score!.toFixed(2)} is below minScore ${req.minScore}: ${survived} mutant(s) survived.`
              : generated.length === 0
                ? "No mutants: the diff changes no mutable JS/TS source lines."
                : undefined);
          return {
            workspaceId: rev.workspaceId,
            revisionId: rev.revisionId,
            againstRevisionId: against.revisionId,
            isolation,
            ok: (extra.ok ?? true) && !belowMin,
            ...(message !== undefined ? { message } : {}),
            score,
            mutantsGenerated: generated.length,
            mutantsRun: results.length,
            killed,
            survived,
            timedOut,
            droppedInvalid,
            droppedEquivalent,
            skippedFiles,
            hunks,
            runners: suites.map((s) => s.kind),
            baselineMs: extra.baselineMs,
            forkMs: extra.forkMs,
            summedMutantMs: results.reduce((a, r) => a + r.durationMs, 0),
            wallTimeMs: Math.round(performance.now() - startedAt),
          };
        };

        if (selected.length === 0) return report([], { baselineMs: 0, forkMs: 0 });

        /** Runs every suite whole in `rootDir`, stopping at the first that fails. */
        const runSuites = (rootDir: string, timeoutMs: number) =>
          Effect.gen(function* () {
            let durationMs = 0;
            let slowestMs = 0;
            for (const suite of suites) {
              const { cmd, env } = detector.buildShardCommand({
                rootDir,
                runner: suite.kind,
                files: suite.testFiles,
                shardIndex: 0,
                shardCount: 1,
                allFiles: true,
              });
              const exec = yield* sandbox.execute({
                rootDir,
                cmd,
                env,
                isolation,
                timeoutMs,
                shardFiles: suite.testFiles,
              });
              durationMs += exec.durationMs;
              slowestMs = Math.max(slowestMs, exec.durationMs);
              if (exec.timedOut || exec.exitCode !== 0) {
                return { ok: false, timedOut: exec.timedOut, durationMs, slowestMs, runner: suite.kind, exec };
              }
            }
            return { ok: true, timedOut: false, durationMs, slowestMs, runner: null, exec: null };
          });

        // The unmutated revision must pass, or a failing mutant proves nothing.
        const baseline = yield* runSuites(rev.rootDir, req.timeoutMs ?? cfg.defaultTimeoutMs);
        if (!baseline.ok) {
          const tail = `${baseline.exec?.stdout ?? ""}\n${baseline.exec?.stderr ?? ""}`.trim().slice(-2000);
          return report([], {
            ok: false,
            message: `The unmutated revision fails its own ${baseline.runner} suite, so no mutant can be scored. Fix the tests first.\n${tail}`,
            baselineMs: baseline.durationMs,
            forkMs: 0,
          });
        }
        const timeoutMs =
          req.timeoutMs ?? Math.min(cfg.defaultTimeoutMs, baseline.slowestMs * 4 + 2000);

        const slotCount = Math.min(req.concurrency ?? cfg.maxConcurrency, selected.length);
        const slotsRoot = Path.join(cfg.dataDir, "mutants", `mut-${Crypto.randomBytes(6).toString("hex")}`);
        let forkMs = 0;
        const timed = <T>(fn: () => T): T => {
          const t0 = performance.now();
          try {
            return fn();
          } finally {
            forkMs += performance.now() - t0;
          }
        };

        const results: Array<MutantResult> = new Array(selected.length);
        let nextIndex = 0;

        const work = Effect.gen(function* () {
          const slots = yield* Effect.try({
            try: () =>
              timed(() =>
                Array.from({ length: slotCount }, (_, k) => {
                  const dir = Path.join(slotsRoot, `slot-${k}`);
                  cloneDirFast(rev.rootDir, dir);
                  return dir;
                }),
              ),
            catch: (e) =>
              new SandboxError({ isolation, message: `mutate_diff could not fork the revision: ${String(e)}` }),
          });

          yield* Effect.forEach(
            slots,
            (slotDir) =>
              Effect.gen(function* () {
                while (nextIndex < selected.length) {
                  const index = nextIndex++;
                  const m = selected[index]!;
                  const target = Path.join(slotDir, m.file);
                  const mutated = applyMutant(sources.get(m.file)!, m);
                  // Unlink first: the slot's file is a hardlink to the revision's own.
                  timed(() => {
                    Fs.rmSync(target, { force: true });
                    Fs.writeFileSync(target, mutated);
                  });
                  const run = yield* runSuites(slotDir, timeoutMs).pipe(
                    Effect.ensuring(
                      Effect.sync(() =>
                        timed(() => {
                          Fs.rmSync(target, { force: true });
                          try {
                            Fs.linkSync(Path.join(rev.rootDir, m.file), target);
                          } catch {
                            Fs.copyFileSync(Path.join(rev.rootDir, m.file), target);
                          }
                        }),
                      ),
                    ),
                  );
                  const lineText = mutated.split("\n")[m.line - 1] ?? "";
                  results[index] = {
                    id: `m${index + 1}`,
                    file: m.file,
                    line: m.line,
                    column: m.column,
                    operator: m.operator,
                    original: m.original,
                    replacement: m.replacement,
                    mutatedLine: lineText.trim().slice(0, 300),
                    status: run.ok ? "survived" : run.timedOut ? "timeout" : "killed",
                    durationMs: run.durationMs,
                  };
                }
              }),
            { concurrency: "unbounded", discard: true },
          );
        }).pipe(
          Effect.ensuring(Effect.sync(() => Fs.rmSync(slotsRoot, { recursive: true, force: true }))),
        );
        yield* work;

        return report(results, { baselineMs: baseline.durationMs, forkMs: Math.round(forkMs) });
      });

    const service: TestOrchestratorService = {
      mutateDiff,
      uploadTest: (req) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const created = yield* store.createWorkspace({
            ...(req.name !== undefined ? { name: req.name } : {}),
            ...(req.repo !== undefined ? { repo: req.repo } : {}),
            ...(req.files !== undefined ? { files: req.files } : {}),
            ...(req.sourceDir !== undefined ? { sourceDir: req.sourceDir } : {}),
            ...(req.gitUrl !== undefined ? { gitUrl: req.gitUrl } : {}),
            ...(req.ref !== undefined ? { ref: req.ref } : {}),
            ...(req.runner !== undefined ? { runnerOverride: req.runner } : {}),
          });

          return {
            workspaceId: created.workspaceId,
            revisionId: created.revision.revisionId,
            name: created.name,
            repoId: created.repoId,
            snapshotHash: created.revision.snapshotHash,
            fileCount: created.fileCount,
            detected: created.revision.detected,
            durationMs: Math.round(performance.now() - startedAt),
          };
        }),

      modifyTest: (req) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const modified = yield* store.modifyWorkspace({
            workspaceId: req.workspaceId,
            ...(req.baseRevisionId !== undefined
              ? { baseRevisionId: req.baseRevisionId }
              : {}),
            ...(req.files !== undefined ? { files: req.files } : {}),
            ...(req.deletePaths !== undefined
              ? { deletePaths: req.deletePaths }
              : {}),
            ...(req.patch !== undefined ? { patch: req.patch } : {}),
            ...(req.runner !== undefined ? { runnerOverride: req.runner } : {}),
          });

          return {
            workspaceId: req.workspaceId,
            revisionId: modified.revision.revisionId,
            parentRevisionId: modified.parentRevisionId,
            snapshotHash: modified.revision.snapshotHash,
            changedFiles: modified.changedFiles,
            deletedFiles: modified.deletedFiles,
            detected: modified.revision.detected,
            durationMs: Math.round(performance.now() - startedAt),
          };
        }),

      runTest: (req) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const runId = `run_${Crypto.randomBytes(6).toString("hex")}`;
          const rev = yield* store.getRevision(req.workspaceId, req.revisionId);
          const repoId = yield* store.repoIdOf(rev.workspaceId);

          const detected =
            req.runner && req.runner !== rev.detected.kind
              ? yield* detector.detect(rev.rootDir, req.runner)
              : rev.detected;

          const isolation: IsolationMode =
            req.isolation ?? cfg.defaultIsolation;
          const mode: RunMode = req.mode ?? "all";
          const timeoutMs = req.timeoutMs ?? cfg.defaultTimeoutMs;

          const results: Array<SuiteRunResult> = [];
          for (const suite of suitesToRun(detected, mode, req.runner !== undefined)) {
            results.push(yield* runSuite(startedAt, repoId, runId, rev, suite, req, mode, isolation, timeoutMs));
          }

          const primary = results[0]!;
          const sum = (pick: (r: SuiteRunResult) => number) => results.reduce((a, r) => a + pick(r), 0);
          const failing = results.filter((r) => !r.ok && r.message !== undefined);
          const message =
            results.length === 1
              ? primary.message
              : failing.length > 0
                ? failing.map((r) => `${r.runner}: ${r.message}`).join(" ")
                : undefined;

          return {
            runId,
            workspaceId: rev.workspaceId,
            revisionId: rev.revisionId,
            runner: primary.runner,
            isolation,
            mode,
            ok: results.every((r) => r.ok),
            ...(message !== undefined ? { message } : {}),
            passed: sum((r) => r.passed),
            failed: sum((r) => r.failed),
            skipped: sum((r) => r.skipped),
            totalTestsSelected: sum((r) => r.totalTestsSelected),
            totalTestsInRepo: sum((r) => r.totalTestsInRepo),
            selection: primary.selection,
            cachedShards: sum((r) => r.cachedShards),
            executedShards: sum((r) => r.executedShards),
            wallTimeMs: Math.round(performance.now() - startedAt),
            summedShardMs: sum((r) => r.summedShardMs),
            shards: results.flatMap((r) => r.shards),
            ...(primary.imbalance !== undefined ? { imbalance: primary.imbalance } : {}),
            suites: results,
          };
        }),

      sendCodeDiff: (req) =>
        Effect.gen(function* () {
          if (req.diff.trim() === "") {
            return yield* new InvalidInputError({
              message: "send_code_diff requires a non-empty unified `diff`",
            });
          }

          const applied = yield* service.modifyTest({
            workspaceId: req.workspaceId,
            patch: req.diff,
            ...(req.baseRevisionId !== undefined ? { baseRevisionId: req.baseRevisionId } : {}),
            ...(req.runner !== undefined ? { runner: req.runner } : {}),
          });

          // The new revision already carries the runner, so the run does not pass it again.
          const run = yield* service.runTest({
            workspaceId: req.workspaceId,
            revisionId: applied.revisionId,
            mode: req.mode ?? "affected",
            ...(req.filter !== undefined ? { filter: req.filter } : {}),
            ...(req.shards !== undefined ? { shards: req.shards } : {}),
            ...(req.isolation !== undefined ? { isolation: req.isolation } : {}),
            ...(req.noCache !== undefined ? { noCache: req.noCache } : {}),
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            ...(req.externalRef !== undefined ? { externalRef: req.externalRef } : {}),
          });

          return {
            workspaceId: req.workspaceId,
            revisionId: applied.revisionId,
            parentRevisionId: applied.parentRevisionId,
            changedFiles: applied.changedFiles,
            deletedFiles: applied.deletedFiles,
            ok: run.ok,
            applyMs: applied.durationMs,
            run,
          };
        }),
    };

    return service;
  }),
);
