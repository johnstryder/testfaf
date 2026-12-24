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
  AttemptOutcome,
  DetectedRunner,
  DetectedSuite,
  FailBefore,
  FailBeforeTest,
  FlakeStatus,
  Integrity,
  IntegrityNote,
  IsolationMode,
  ModifyTestRequest,
  ModifyTestResponse,
  MutantResult,
  MutateDiffRequest,
  MutateDiffResponse,
  MutatedHunk,
  MutationOperator,
  QuarantineEntry,
  QuarantineFileRequest,
  QuarantineListResponse,
  QuarantinedFileOutcome,
  RunMode,
  RunTestRequest,
  RunTestResponse,
  Selection,
  SendCodeDiffRequest,
  SendCodeDiffResponse,
  ShardResult,
  SuiteRunResult,
  TestCaseResult,
  UnquarantineFileRequest,
  UnquarantineFileResponse,
  UploadTestRequest,
  UploadTestResponse,
} from "../schema.ts";
import { ResultCache } from "./cache.ts";
import { matchedNoTests, parseFileTimings, RunnerDetector } from "./detector.ts";
import { FileDurations } from "./durations.ts";
import { linkedFingerprint } from "./fingerprint.ts";
import { classifyTest, loadErrorOf, splitDelta, UNHANDLED_ERROR } from "./fail-before.ts";
import { collectShardClosure, DependencyGraph, GRAPH_RUNNERS } from "./graph.ts";
import { compareTestFiles, countNotes, testFilesOf, trajectoryNote } from "./integrity.ts";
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
import { odinPackagesOf } from "./odin.ts";
import { quarantineBudgetWarning, resolveCodeowner } from "./quarantine.ts";
import { rstestScriptFlags } from "./rstest.ts";
import { imbalanceOf, planShards } from "./shard-balance.ts";
import { cloneDirFast, type RevisionRecord, SnapshotStore } from "./snapshot-store.ts";
import { filterReplacesFiles } from "./jvm.ts";
import { extractJunit, FAIL_BEFORE_RUNNERS, failedTestsOf, MAX_FAILED_TESTS, parseJunit, REPORTS_TESTS } from "./test-report.ts";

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

  readonly listQuarantined: (
    workspaceId: string,
  ) => Effect.Effect<QuarantineListResponse, WorkspaceNotFound>;

  readonly quarantineFile: (
    workspaceId: string,
    req: QuarantineFileRequest,
  ) => Effect.Effect<QuarantineEntry, WorkspaceNotFound | RevisionNotFound | InvalidInputError>;

  readonly unquarantineFile: (
    workspaceId: string,
    req: UnquarantineFileRequest,
  ) => Effect.Effect<UnquarantineFileResponse, WorkspaceNotFound | RevisionNotFound>;
}

/** What the tests did on before, as remembered in `fail_before_memo`. */
interface BeforeSide {
  readonly tests: ReadonlyArray<TestCaseResult>;
  /** The second try of each test that failed. */
  readonly rerun: ReadonlyArray<TestCaseResult>;
  readonly loadErrors: Readonly<Record<string, string>>;
}

/** Root config files `collectShardClosure` puts in every closure; they link no test to the change. */
const LOADED_BY_EVERY_CLOSURE = new Set(["package.json", "tsconfig.json", "bunfig.toml", "pyproject.toml"]);

export class TestOrchestrator extends Context.Service<
  TestOrchestrator,
  TestOrchestratorService
>()("TestOrchestrator") {}

/** How many times a doubtful red is rerun (flake-quarantine decision D2). */
export const FLAKE_RERUNS = 2;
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
      quiet = false,
    ): Effect.Effect<{ result: SuiteRunResult; selected: Array<string> }, SandboxError> =>
      Effect.gen(function* () {
          const runner = suite.kind;
          const allTests = suite.testFiles;

          let selectedTests: Array<string>;
          let selection: Selection;
          /** Every test passed before, and this run covers all that could have changed since. */
          let provenBefore = false;
          if (mode === "files") {
            const named = req.files ?? [];
            // Files of one Odin package must not land in two shards: each would run all its tests.
            selectedTests = runner === "odin-test" ? odinPackagesOf(named) : [...named];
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

          const desiredShards = suite.supportsSharding && !(req.filter !== undefined && filterReplacesFiles(runner))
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

          // A red is rerun only when in doubt (D2): a file has flake history, or it passed on
          // the parent revision, which holds when the parent is green and the file itself did
          // not change since. Anything else reports at once, so real failures stay fast.
          const parentGreen = rev.parentRevisionId
            ? yield* store.isGreen(rev.parentRevisionId, runner)
            : false;
          const changedHere = new Set(rev.changedFiles);
          const inDoubt = (files: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              if (parentGreen && files.some((f) => !changedHere.has(f))) return true;
              return (yield* store.flakyFiles(repoId, runner, files)).size > 0;
            });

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

                const attempt = Effect.gen(function* () {
                  const exec = yield* sandbox.execute({
                    rootDir: rev.rootDir,
                    cmd,
                    env,
                    isolation,
                    timeoutMs,
                    shardFiles,
                    shardIndex,
                  });
                  const report = REPORTS_TESTS.has(runner) ? extractJunit(exec.stdout) : { xml: null, rest: exec.stdout };
                  const stdout = report.rest;
                  const noMatch = matchedNoTests(runner, `${stdout}\n${exec.stderr}`, exec.exitCode);
                  const outcome: AttemptOutcome = exec.timedOut
                    ? "timeout"
                    : exec.exitCode === 0 || noMatch
                      ? "pass"
                      : "fail";
                  return { exec, report, stdout, noMatch, outcome };
                });

                const first = yield* attempt;
                const { exec, report, stdout, noMatch } = first;
                const firstEnded = performance.now();
                const tests = report.xml !== null ? parseJunit(report.xml, { zeroBasedLines: runner === "pytest" }) : null;
                const timings = parseFileTimings(runner, stdout, exec.stderr, shardFiles);
                const testWorkMs = Object.values(timings).reduce((a, b) => a + b, 0);
                const ready = exec.readyAt !== undefined ? Math.min(Math.max(exec.readyAt, dispatched), firstEnded) : undefined;
                // Test work is what the runner timed; everything before it in the shard is startup.
                const workStart =
                  Object.keys(timings).length > 0 ? Math.max(ready ?? dispatched, firstEnded - testWorkMs) : undefined;
                const counts = noMatch
                  ? { passed: 0, failed: 0, skipped: 0 }
                  : detector.parseOutput(runner, stdout, exec.stderr, exec.exitCode);

                // A red keeps its first attempt's output and counts, so the failure stays readable.
                const attempts: Array<AttemptOutcome> = [first.outcome];
                let durationMs = exec.durationMs;
                if (first.outcome === "fail" && (yield* inDoubt(shardFiles))) {
                  for (let i = 0; i < FLAKE_RERUNS && attempts.at(-1) !== "pass"; i++) {
                    const rerun = yield* attempt;
                    attempts.push(rerun.outcome);
                    durationMs += rerun.exec.durationMs;
                  }
                }
                const flakeStatus: FlakeStatus | undefined =
                  first.outcome === "pass"
                    ? undefined
                    : first.outcome === "timeout"
                      ? "timeout"
                      : attempts.includes("pass")
                        ? "flaky"
                        : "failed";
                if (flakeStatus === "flaky") yield* store.recordFlip(repoId, runner, shardFiles);

                const result: ShardResult = {
                  shardIndex,
                  shardCount: buckets.length,
                  files: shardFiles,
                  // A rerun that passed does not make the shard ok: it is reported as flaky.
                  ok: first.outcome === "pass",
                  exitCode: exec.exitCode,
                  cached: false,
                  cacheKey,
                  passed: counts.passed,
                  failed: counts.failed,
                  skipped: counts.skipped,
                  durationMs,
                  isolation,
                  stdout,
                  stderr: exec.stderr,
                  ...(tests !== null ? { tests } : {}),
                  ...(flakeStatus !== undefined ? { flakeStatus, attempts } : {}),
                  dispatchedAt: sinceStart(dispatched),
                  ...(ready !== undefined ? { readyAt: sinceStart(ready) } : {}),
                  ...(workStart !== undefined ? { workStartAt: sinceStart(workStart) } : {}),
                  endAt: sinceStart(attempts.length > 1 ? performance.now() : firstEnded),
                };

                // Only passes are remembered, never a failure, even one a rerun turned green
                // (cache oracle LAW 3), so a flaky failure can clear on the next run.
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

          // Evaluate quarantine lifecycle for every executed/cached file on unfiltered non-quiet runs.
          const quarantinedOutcomes: Array<QuarantinedFileOutcome> = [];
          const nonBlockingQuarantined = new Set<string>();
          if (!quiet && req.filter === undefined) {
            const isTouchedByRevision = (file: string): boolean => {
              if (changedHere.has(file)) return true;
              if (changedHere.size === 0 || !GRAPH_RUNNERS.has(runner)) return false;
              return collectShardClosure(rev.rootDir, [file]).some(
                (dep) => changedHere.has(dep) && !LOADED_BY_EVERY_CLOSURE.has(dep),
              );
            };

            for (const shard of shardResults) {
              const failedTestFiles = shard.tests
                ? new Set(shard.tests.filter((t) => t.status === "failed").map((t) => t.file))
                : null;

              for (const file of shard.files) {
                const fileFailed = shard.ok
                  ? false
                  : failedTestFiles !== null && failedTestFiles.size > 0
                    ? failedTestFiles.has(file)
                    : true;
                const outcome: AttemptOutcome = !fileFailed
                  ? "pass"
                  : shard.flakeStatus === "timeout"
                    ? "timeout"
                    : "fail";
                const flipped = fileFailed && shard.flakeStatus === "flaky";

                const updated = yield* store.recordQuarantineOutcome({
                  repoId,
                  runner,
                  file,
                  snapshotHash: rev.snapshotHash,
                  outcome,
                  flipped,
                });
                if (!updated) continue;

                const { entry, transitioned } = updated;
                const touched = isTouchedByRevision(file);
                const blocking =
                  entry.status === "active" && transitioned !== "reentered"
                    ? touched
                    : true;
                if (!blocking) nonBlockingQuarantined.add(file);

                let note: string | undefined;
                if (transitioned === "exited") {
                  note = `Auto-exited quarantine after ${entry.consecutivePasses} consecutive passes across ${entry.distinctPassHashes} distinct hashes`;
                } else if (transitioned === "expired") {
                  note = `Quarantine TTL expired after ${entry.ageDays} days; admin must fix, delete, or re-quarantine with a new reason`;
                } else if (transitioned === "ejected") {
                  note = `Ejected to failing after ${entry.consecutiveFailures} straight failures; now blocking`;
                } else if (transitioned === "reentered") {
                  note = `Re-quarantined with higher bar (${entry.requiredPasses} passes across >= ${entry.requiredHashes} hashes) after flipping within ${cfg.quarantineReentryWindowDays} days of exit`;
                } else if (entry.status === "active" && touched) {
                  note = "Blocking because revision changes touch this file or its import closure";
                } else if (entry.status === "expired") {
                  note = "Quarantine TTL expired; admin must fix, delete, or re-quarantine with a new reason";
                } else if (entry.status === "ejected") {
                  note = "Ejected to failing; now blocking";
                }

                quarantinedOutcomes.push({
                  file: entry.file,
                  runner: entry.runner,
                  status: entry.status,
                  owner: entry.owner,
                  reason: entry.reason,
                  quarantinedAt: entry.quarantinedAt,
                  expiresAt: entry.expiresAt,
                  ageDays: entry.ageDays,
                  outcome,
                  blocking,
                  consecutivePasses: entry.consecutivePasses,
                  distinctPassHashes: entry.distinctPassHashes,
                  requiredPasses: entry.requiredPasses,
                  requiredHashes: entry.requiredHashes,
                  consecutiveFailures: entry.consecutiveFailures,
                  ...(note !== undefined ? { note } : {}),
                });
              }
            }
          }

          const shardBlockingOk = (s: ShardResult): boolean => {
            if (s.ok) return true;
            if (s.tests && s.tests.some((t) => t.status === "failed")) {
              return s.tests
                .filter((t) => t.status === "failed")
                .every((t) => nonBlockingQuarantined.has(t.file));
            }
            return s.files.length > 0 && s.files.every((f) => nonBlockingQuarantined.has(f));
          };

          // Skipped tests did not run. Tests were selected, so something changed since the last
          // green run: a run in which none of them ran proves nothing about the change.
          const noneRan = shardResults.every(shardBlockingOk) && passed + failed === 0;
          const failedTests = REPORTS_TESTS.has(runner) ? failedTestsOf(shardResults) : undefined;
          // Tests known to be left out may fail. A run of named files does not claim to cover them.
          const missed = runner === "rstest" && mode !== "files" ? rstestScriptFlags(rev.rootDir).missed : null;
          const ok = shardResults.every(shardBlockingOk) && !noneRan && missed === null;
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
              : missed !== null
                ? { message: `Not green, because some tests may not have run: ${missed}` }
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
            ...(failedTests !== undefined ? { failedTests } : {}),
            ...(imbalance !== undefined ? { imbalance } : {}),
            ...(quarantinedOutcomes.length > 0 ? { quarantined: quarantinedOutcomes } : {}),
          };
          return { selected: selectedTests, result };
      });

    /** Runs `files` of `suite` on a revision the caller never asked about: nothing is logged or marked green. */
    const runFilesQuietly = (
      runStart: number,
      repoId: string,
      rev: RevisionRecord,
      suite: DetectedSuite,
      files: ReadonlyArray<string>,
      req: RunTestRequest,
      noCache: boolean,
      isolation: IsolationMode,
      timeoutMs: number,
    ) =>
      pickAndRun(
        runStart,
        repoId,
        rev,
        suite,
        {
          workspaceId: rev.workspaceId,
          revisionId: rev.revisionId,
          mode: "files",
          files: [...files],
          noCache,
          ...(req.filter !== undefined ? { filter: req.filter } : {}),
          ...(req.shards !== undefined ? { shards: req.shards } : {}),
        },
        "files",
        isolation,
        timeoutMs,
        true,
      ).pipe(Effect.map(({ result }) => result.shards));

    /**
     * The tests on before, then a second try of every file with a failing test. A file with no
     * test cases did not load; `loadErrors` keeps the runner's first error for it.
     */
    const runBefore = (
      runStart: number,
      repoId: string,
      overlay: RevisionRecord,
      suite: DetectedSuite,
      files: ReadonlyArray<string>,
      req: RunTestRequest,
      isolation: IsolationMode,
      timeoutMs: number,
    ): Effect.Effect<BeforeSide, SandboxError> =>
      Effect.gen(function* () {
        const shards = yield* runFilesQuietly(
          runStart,
          repoId,
          overlay,
          suite,
          files,
          req,
          req.noCache ?? false,
          isolation,
          timeoutMs,
        );
        const tests = shards.flatMap((s) => s.tests ?? []).filter((t) => t.name !== UNHANDLED_ERROR);
        const loadErrors: Record<string, string> = {};
        for (const shard of shards) {
          for (const file of shard.files) {
            if (shard.ok || tests.some((t) => t.file === file)) continue;
            const error = loadErrorOf(file, shard.stderr);
            if (error) loadErrors[file] = error;
          }
        }
        const failing = new Set(tests.filter((t) => t.status === "failed").map((t) => t.id));
        const failingFiles = [...new Set(tests.filter((t) => failing.has(t.id)).map((t) => t.file))];
        const rerun =
          failingFiles.length === 0
            ? []
            : (yield* runFilesQuietly(runStart, repoId, overlay, suite, failingFiles, req, true, isolation, timeoutMs))
                .flatMap((s) => s.tests ?? [])
                .filter((t) => failing.has(t.id));
        return { tests, rerun, loadErrors };
      });

    /**
     * Fail-before for one suite's run: when it ran a test file changed since before, those
     * files also run on an overlay of before's source with after's tests, and each test is
     * judged. Analytics only, so nothing here can fail the run or change `ok`.
     */
    const failBeforeFor = (
      runStart: number,
      repoId: string,
      rev: RevisionRecord,
      suite: DetectedSuite,
      req: RunTestRequest,
      selected: ReadonlyArray<string>,
      run: SuiteRunResult,
      isolation: IsolationMode,
      timeoutMs: number,
    ): Effect.Effect<FailBefore | undefined> =>
      Effect.gen(function* () {
        const runner = suite.kind;
        const found = yield* store.beforeRevision(rev, runner);
        if (!found) return undefined;
        const { testDelta, srcDelta } = splitDelta(found.delta, suite.testFiles);
        const changed = new Set(testDelta);
        const judged = selected.filter((f) => changed.has(f) && Fs.existsSync(Path.join(rev.rootDir, f)));
        if (judged.length === 0) return undefined;

        const base = { before: found.before.revisionId, testDelta, srcDelta };
        if (srcDelta.length === 0) return { ...base, skipped: "no_source_change" as const, tests: [] };
        if (!FAIL_BEFORE_RUNNERS.has(runner)) return { ...base, skipped: "unsupported_runner" as const, tests: [] };

        return yield* Effect.gen(function* () {
          const overlay = yield* store.forkOverlay({ before: found.before, after: rev, paths: testDelta, key: runner });
          const linked = yield* Effect.tryPromise(() => linkedFingerprint(overlay.rootDir)).pipe(
            Effect.orElseSucceed(() => null),
          );
          const memoKey = Crypto.createHash("sha256")
            .update(
              JSON.stringify({
                v: 1,
                before: found.before.snapshotHash,
                overlay: overlay.snapshotHash,
                runner,
                linked,
                filter: req.filter ?? "",
                files: [...judged].sort(),
              }),
            )
            .digest("hex");
          const remembered =
            linked !== null && !req.noCache ? ((yield* store.getFailBeforeMemo(memoKey)) as BeforeSide | null) : null;
          const side =
            remembered ?? (yield* runBefore(runStart, repoId, overlay, suite, judged, req, isolation, timeoutMs));
          if (!remembered && linked !== null) yield* store.putFailBeforeMemo(memoKey, rev.workspaceId, side);

          const judgedFiles = new Set(judged);
          const sources = new Set(srcDelta);
          const beforeById = new Map(side.tests.map((t) => [t.id, t]));
          const rerunById = new Map(side.rerun.map((t) => [t.id, t]));
          const reachesByFile = new Map<string, ReadonlyArray<string> | null>();
          const reachesOf = (file: string) => {
            if (!reachesByFile.has(file)) {
              reachesByFile.set(
                file,
                GRAPH_RUNNERS.has(runner)
                  ? collectShardClosure(rev.rootDir, [file]).filter((f) => sources.has(f) && !LOADED_BY_EVERY_CLOSURE.has(f))
                  : null,
              );
            }
            return reachesByFile.get(file)!;
          };

          const tests: Array<FailBeforeTest> = run.shards
            .flatMap((s) => s.tests ?? [])
            .filter((t) => judgedFiles.has(t.file) && t.status !== "skipped")
            .map((after) => {
              const before = beforeById.get(after.id) ?? null;
              const loadError = side.loadErrors[after.file];
              const { verdict, confidence, reason } = classifyTest({
                after,
                before,
                rerun: rerunById.get(after.id) ?? null,
                reaches: reachesOf(after.file),
                ...(loadError !== undefined ? { loadError } : {}),
              });
              return {
                id: after.id,
                file: after.file,
                verdict,
                confidence,
                before: before && {
                  status: before.status,
                  ...(before.kind !== undefined ? { kind: before.kind } : {}),
                  ...(before.message !== undefined ? { message: before.message } : {}),
                  file: before.file,
                  ...(before.line !== undefined ? { line: before.line } : {}),
                },
                after: { status: after.status },
                reason,
              };
            });
          return { ...base, overlayRevisionId: overlay.revisionId, tests } satisfies FailBefore;
        }).pipe(
          Effect.catch((e: SandboxError | SnapshotStoreError) =>
            Effect.succeed<FailBefore>({ ...base, skipped: "before_run_failed", message: e.message, tests: [] }),
          ),
        );
      }).pipe(
        // Analytics never fail the run they describe, even on a bug of their own.
        Effect.catchCause(() => Effect.succeed(undefined)),
      );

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

        const failBefore = yield* failBeforeFor(runStart, repoId, rev, suite, req, selected, run, isolation, timeoutMs);
        if (failBefore) result = { ...result, failBefore };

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

    const integrityOf = (baseRevisionId: string, notes: Array<IntegrityNote>): Integrity | undefined =>
      notes.length > 0 ? { baseRevisionId, notes } : undefined;

    /** The red -> test-only edit -> green trajectory ending at `rev`, which just went green. */
    const trajectory = (rev: RevisionRecord): Effect.Effect<IntegrityNote | null> =>
      Effect.gen(function* () {
        const chain = yield* store.revisionChain(rev);
        const links = [];
        for (const r of chain) {
          links.push({
            revisionId: r.revisionId,
            changedFiles: r.changedFiles,
            testFiles: testFilesOf(r.detected),
            runs: yield* store.runsOf(r.revisionId),
          });
        }
        return trajectoryNote(links);
      });

    /**
     * Findings for a full run of `rev`: compared with the last green revision before it (else
     * the upload), the base's last full run of each suite, the trajectory and a narrowing filter.
     */
    const runIntegrity = (
      rev: RevisionRecord,
      req: RunTestRequest,
      results: ReadonlyArray<SuiteRunResult>,
    ): Effect.Effect<Integrity | undefined> =>
      Effect.gen(function* () {
        const chain = yield* store.revisionChain(rev);
        let base = chain[chain.length - 1]!;
        const changed = new Set<string>();
        for (let i = 0; i < chain.length - 1; i++) {
          for (const f of chain[i]!.changedFiles) changed.add(f);
          if (yield* store.isGreen(chain[i + 1]!.revisionId, rev.detected.kind)) {
            base = chain[i + 1]!;
            break;
          }
        }

        const notes: Array<IntegrityNote> = [];
        const filtered = req.filter !== undefined;
        if (filtered) {
          notes.push({
            code: "gate_narrowed",
            pattern: "I",
            message: `This all run used filter "${req.filter}", so it is not the whole suite.`,
          });
        }
        if (!filtered && results.every((r) => r.ok)) {
          const note = yield* trajectory(rev);
          if (note) notes.push(note);
        }
        if (!filtered && base.revisionId !== rev.revisionId) {
          const baseRuns = yield* store.runsOf(base.revisionId);
          for (const r of results) {
            const full = baseRuns.find((b) => b.runner === r.runner && b.mode === "all" && !b.filtered);
            if (full) notes.push(...countNotes(full, r));
          }
        }
        notes.push(
          ...compareTestFiles({
            baseDir: base.rootDir,
            headDir: rev.rootDir,
            baseTests: testFilesOf(base.detected),
            headTests: testFilesOf(rev.detected),
            paths: [...changed],
            baseRevisionId: base.revisionId,
          }),
        );
        return integrityOf(base.revisionId, notes);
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
          const parent = yield* store.getRevision(req.workspaceId, modified.parentRevisionId);
          const integrity = integrityOf(
            parent.revisionId,
            compareTestFiles({
              baseDir: parent.rootDir,
              headDir: modified.revision.rootDir,
              baseTests: testFilesOf(parent.detected),
              headTests: testFilesOf(modified.revision.detected),
              paths: modified.changedFiles,
              baseRevisionId: parent.revisionId,
            }),
          );

          return {
            workspaceId: req.workspaceId,
            revisionId: modified.revision.revisionId,
            parentRevisionId: modified.parentRevisionId,
            snapshotHash: modified.revision.snapshotHash,
            changedFiles: modified.changedFiles,
            deletedFiles: modified.deletedFiles,
            detected: modified.revision.detected,
            durationMs: Math.round(performance.now() - startedAt),
            ...(integrity ? { integrity } : {}),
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

          const suites = suitesToRun(detected, mode, req.runner !== undefined);
          const results: Array<SuiteRunResult> = [];
          for (const suite of suites) {
            results.push(yield* runSuite(startedAt, repoId, runId, rev, suite, req, mode, isolation, timeoutMs));
          }

          const integrity = mode === "all" ? yield* runIntegrity(rev, req, results) : undefined;
          const primary = results[0]!;
          const sum = (pick: (r: SuiteRunResult) => number) => results.reduce((a, r) => a + pick(r), 0);
          const totalTestsInRepo = sum((r) => r.totalTestsInRepo);
          const allQuarantined = results.flatMap((r) => r.quarantined ?? []);

          // Top-level warning when active quarantined files exceed the repo's budget (default 5%).
          const warnings: Array<string> = [];
          const repoQuarantined = yield* store.listQuarantined(repoId);
          const repoTestKeys = new Set(
            suites.flatMap((s) => s.testFiles.map((f) => `${s.kind}:${f}`)),
          );
          const activeQuarantinedCount = repoQuarantined.filter(
            (e) => e.status === "active" && repoTestKeys.has(`${e.runner}:${e.file}`),
          ).length;
          const budgetWarning = quarantineBudgetWarning(
            activeQuarantinedCount,
            totalTestsInRepo,
            cfg.quarantineBudgetRatio,
          );
          if (budgetWarning !== null) warnings.push(budgetWarning);

          const failing = results.filter((r) => !r.ok && r.message !== undefined);
          // Known only if every suite with a failure listed its failed tests, and one listed any.
          const failedTests =
            results.some((r) => r.failedTests !== undefined) &&
            results.every((r) => r.failedTests !== undefined || (r.failed === 0 && r.shards.every((s) => s.ok)))
              ? results.flatMap((r) => r.failedTests ?? []).slice(0, MAX_FAILED_TESTS)
              : undefined;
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
            totalTestsInRepo,
            selection: primary.selection,
            cachedShards: sum((r) => r.cachedShards),
            executedShards: sum((r) => r.executedShards),
            wallTimeMs: Math.round(performance.now() - startedAt),
            summedShardMs: sum((r) => r.summedShardMs),
            shards: results.flatMap((r) => r.shards),
            ...(failedTests !== undefined ? { failedTests } : {}),
            ...(primary.imbalance !== undefined ? { imbalance: primary.imbalance } : {}),
            suites: results,
            ...(primary.failBefore !== undefined ? { failBefore: primary.failBefore } : {}),
            ...(allQuarantined.length > 0 ? { quarantined: allQuarantined } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
            ...(integrity ? { integrity } : {}),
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

          const notes = [...(applied.integrity?.notes ?? [])];
          if (run.ok && req.filter === undefined) {
            const rev = yield* store.getRevision(req.workspaceId, applied.revisionId);
            const note = yield* trajectory(rev);
            if (note) notes.unshift(note);
          }
          const integrity = integrityOf(applied.parentRevisionId, notes);

          return {
            workspaceId: req.workspaceId,
            revisionId: applied.revisionId,
            parentRevisionId: applied.parentRevisionId,
            changedFiles: applied.changedFiles,
            deletedFiles: applied.deletedFiles,
            ok: run.ok,
            applyMs: applied.durationMs,
            run,
            ...(integrity ? { integrity } : {}),
          };
        }),

      listQuarantined: (workspaceId) =>
        Effect.gen(function* () {
          const repoId = yield* store.repoIdOf(workspaceId);
          const entries = yield* store.listQuarantined(repoId);
          return { repoId, entries };
        }),

      quarantineFile: (workspaceId, req) =>
        Effect.gen(function* () {
          const rev = yield* store.getRevision(workspaceId);
          const repoId = yield* store.repoIdOf(workspaceId);
          const runner = req.runner ?? rev.detected.kind;
          const owner =
            req.owner?.trim() ||
            resolveCodeowner(rev.rootDir, req.file) ||
            "unassigned";
          return yield* store.quarantineFile({
            repoId,
            runner,
            file: req.file,
            reason: req.reason,
            owner,
          });
        }),

      unquarantineFile: (workspaceId, req) =>
        Effect.gen(function* () {
          const rev = yield* store.getRevision(workspaceId);
          const repoId = yield* store.repoIdOf(workspaceId);
          const runner = req.runner ?? rev.detected.kind;
          const removed = yield* store.unquarantineFile(repoId, runner, req.file);
          return { removed, file: req.file, runner };
        }),
    };

    return service;
  }),
);
