import * as Schema from "effect/Schema";

export const RunnerKind = Schema.Literals([
  "bun",
  "vitest",
  "playwright",
  "cypress",
  "maestro",
  "jest",
  "node-test",
  "rstest",
  "pytest",
  "cargo-nextest",
  "cargo-test",
  "go-test",
  "gradle",
  "maven",
  "ctest",
  "gtest",
  "swift-test",
  "zig-test",
  "dotnet-test",
  "tunit",
  "rspec",
  "minitest",
  "phpunit",
  "pest",
  "deno",
  "odin-test",
  "gleam",
  "roc-test",
  "dart-test",
  "flutter-test",
  "moonbit",
  "exunit",
  "mojo",
  "lean",
  "blood-test",
]);
export type RunnerKind = typeof RunnerKind.Type;

export const IsolationMode = Schema.Literals([
  "process",
  "namespace",
  "firecracker",
  "cloudflare",
]);
export type IsolationMode = typeof IsolationMode.Type;

export const RunMode = Schema.Literals(["all", "affected", "files"]);
export type RunMode = typeof RunMode.Type;

export const DetectedSuite = Schema.Struct({
  kind: RunnerKind,
  confidence: Schema.Number,
  reason: Schema.String,
  commandPreview: Schema.String,
  supportsSharding: Schema.Boolean,
  testFiles: Schema.Array(Schema.String),
});
export type DetectedSuite = typeof DetectedSuite.Type;

export const DetectedRunner = Schema.Struct({
  kind: RunnerKind,
  confidence: Schema.Number,
  reason: Schema.String,
  commandPreview: Schema.String,
  supportsSharding: Schema.Boolean,
  testFiles: Schema.Array(Schema.String),
  /** All test suites discovered across polyglot monorepos (primary suite first). */
  suites: Schema.Array(DetectedSuite),
  /** True when the caller chose the runner; later edits then keep it. */
  chosen: Schema.optionalKey(Schema.Boolean),
});
export type DetectedRunner = typeof DetectedRunner.Type;

export const UploadTestRequest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  /**
   * Stable identity of the project across uploads (`repoId`), e.g. `acme/app`. It keys per-file
   * durations, so shard balancing outlives the workspace. Defaults to the normalized `gitUrl`,
   * else `name`.
   */
  repo: Schema.optionalKey(Schema.String),
  /** Inline file map `{ "src/add.ts": "...", "test/add.test.ts": "..." }`. */
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Existing local directory to snapshot (CoW/hardlink-friendly). */
  sourceDir: Schema.optionalKey(Schema.String),
  /** Remote git repo URL to shallow-clone and snapshot. */
  gitUrl: Schema.optionalKey(Schema.String),
  /** Optional git branch, tag, or commit ref when using `gitUrl`. */
  ref: Schema.optionalKey(Schema.String),
  /** Optional explicit runner override; otherwise auto-detected. */
  runner: Schema.optionalKey(RunnerKind),
});
export type UploadTestRequest = typeof UploadTestRequest.Type;

export const UploadTestResponse = Schema.Struct({
  workspaceId: Schema.String,
  revisionId: Schema.String,
  name: Schema.String,
  /** The project's identity across uploads; see `repo`. */
  repoId: Schema.String,
  snapshotHash: Schema.String,
  fileCount: Schema.Number,
  detected: DetectedRunner,
  durationMs: Schema.Number,
});
export type UploadTestResponse = typeof UploadTestResponse.Type;

export const ModifyTestRequest = Schema.Struct({
  workspaceId: Schema.String,
  /** Base revision to fork from (defaults to latest revision of workspace). */
  baseRevisionId: Schema.optionalKey(Schema.String),
  /** Files to create or overwrite (tests and/or app source code). */
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Relative file paths to delete. */
  deletePaths: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Optional unified git diff applied onto the workspace overlay. */
  patch: Schema.optionalKey(Schema.String),
  /** Optional runner override for this revision. */
  runner: Schema.optionalKey(RunnerKind),
});
export type ModifyTestRequest = typeof ModifyTestRequest.Type;

/**
 * One test-weakening finding (docs/explore/test-weakening.md). `pattern` is the weakening class:
 * A assertion removed, D tests disabled, H tests deleted, I gate narrowing. The trajectory note
 * (`red_to_green_test_only`) has no class: it says why a test changed, not how.
 */
export const IntegrityNoteCode = Schema.Literals([
  "red_to_green_test_only",
  "gate_narrowed",
  "more_skipped",
  "fewer_ran",
  "assertions_dropped",
  "tests_disabled",
  "tests_removed",
  "test_file_deleted",
  "test_file_undetected",
]);
export type IntegrityNoteCode = typeof IntegrityNoteCode.Type;

export const IntegrityNote = Schema.Struct({
  code: IntegrityNoteCode,
  pattern: Schema.optionalKey(Schema.Literals(["A", "D", "H", "I"])),
  /** The test file the note is about, for per-file notes. */
  file: Schema.optionalKey(Schema.String),
  /** The count at the base revision and now: assertions, markers, tests, skipped or ran. */
  before: Schema.optionalKey(Schema.Number),
  after: Schema.optionalKey(Schema.Number),
  /** For `red_to_green_test_only`: the failing run before the test-only edits. */
  redRunId: Schema.optionalKey(Schema.String),
  message: Schema.String,
});
export type IntegrityNote = typeof IntegrityNote.Type;

/**
 * Advisory test-weakening findings: they never change `ok`. Present only when there is at least
 * one note. `baseRevisionId` is what the test files were compared with.
 */
export const Integrity = Schema.Struct({
  baseRevisionId: Schema.String,
  notes: Schema.Array(IntegrityNote),
});
export type Integrity = typeof Integrity.Type;

export const ModifyTestResponse = Schema.Struct({
  workspaceId: Schema.String,
  revisionId: Schema.String,
  parentRevisionId: Schema.String,
  snapshotHash: Schema.String,
  changedFiles: Schema.Array(Schema.String),
  deletedFiles: Schema.Array(Schema.String),
  detected: DetectedRunner,
  durationMs: Schema.Number,
  /** Test files this edit weakened, compared with the parent revision. */
  integrity: Schema.optionalKey(Integrity),
});
export type ModifyTestResponse = typeof ModifyTestResponse.Type;

export const RunTestRequest = Schema.Struct({
  workspaceId: Schema.String,
  /** Defaults to latest revision of the workspace. */
  revisionId: Schema.optionalKey(Schema.String),
  /** `"all"` (default), `"affected"` (only tests touched by changes), or `"files"`. */
  mode: Schema.optionalKey(RunMode),
  /** Specific test files to run (required when `mode === "files"`). */
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Substring or regex test-name filter passed to the runner. */
  filter: Schema.optionalKey(Schema.String),
  /** Number of parallel shards: min(shards ?? maxConcurrency, maxConcurrency, selected tests), where maxConcurrency defaults to the local CPU count. */
  shards: Schema.optionalKey(Schema.Number),
  /** Explicit runner override; otherwise uses detected runner. */
  runner: Schema.optionalKey(RunnerKind),
  /** Isolation backend (`"process"` default, `"namespace"`, or `"firecracker"`). */
  isolation: Schema.optionalKey(IsolationMode),
  /** Disable content-addressed shard result cache. */
  noCache: Schema.optionalKey(Schema.Boolean),
  /** Per-shard timeout in milliseconds (default 60000). */
  timeoutMs: Schema.optionalKey(Schema.Number),
  /**
   * Version of whatever outside the workspace the boundary tests reach, e.g. the commit SHA of
   * the app an E2E suite drives. It goes into their cache key; without it their passes are
   * never reused, since the outside app may have changed.
   */
  externalRef: Schema.optionalKey(Schema.String),
});
export type RunTestRequest = typeof RunTestRequest.Type;

export const TestCaseStatus = Schema.Literals(["passed", "failed", "skipped"]);
export type TestCaseStatus = typeof TestCaseStatus.Type;

/** One test case of a shard, from the runner's JUnit report. */
export const TestCaseResult = Schema.Struct({
  /** `file::describe > … > name`. */
  id: Schema.String,
  file: Schema.String,
  name: Schema.String,
  status: TestCaseStatus,
  /** Error type of a failure, e.g. `AssertionError` or `TypeError`. */
  kind: Schema.optionalKey(Schema.String),
  /** Failure message, at most 300 characters. */
  message: Schema.optionalKey(Schema.String),
  /** Line of the failing frame in the test file, else the line the test starts on. */
  line: Schema.optionalKey(Schema.Number),
});
export type TestCaseResult = typeof TestCaseResult.Type;

/**
 * How a failing shard was classified, file-level (no per-test parsing yet). `failed`: red on
 * every attempt. `flaky`: red, then green on a rerun of the same files on the same content.
 * `timeout`: the first attempt timed out; timeouts are not rerun.
 */
export const FlakeStatus = Schema.Literals(["failed", "flaky", "timeout"]);
export type FlakeStatus = typeof FlakeStatus.Type;

export const AttemptOutcome = Schema.Literals(["pass", "fail", "timeout"]);
export type AttemptOutcome = typeof AttemptOutcome.Type;

export const QuarantineStatus = Schema.Literals(["active", "exited", "expired", "ejected"]);
export type QuarantineStatus = typeof QuarantineStatus.Type;

/** One quarantined test file's metadata and lifecycle state. */
export const QuarantineEntry = Schema.Struct({
  repoId: Schema.String,
  runner: RunnerKind,
  file: Schema.String,
  status: QuarantineStatus,
  owner: Schema.String,
  reason: Schema.String,
  quarantinedAt: Schema.String,
  expiresAt: Schema.String,
  exitedAt: Schema.optionalKey(Schema.String),
  ageDays: Schema.Number,
  consecutivePasses: Schema.Number,
  distinctPassHashes: Schema.Number,
  requiredPasses: Schema.Number,
  requiredHashes: Schema.Number,
  consecutiveFailures: Schema.Number,
  reentryCount: Schema.Number,
});
export type QuarantineEntry = typeof QuarantineEntry.Type;

/** Outcome of a quarantined (or just-transitioned) file in a `run_test` call. */
export const QuarantinedFileOutcome = Schema.Struct({
  file: Schema.String,
  runner: RunnerKind,
  status: QuarantineStatus,
  owner: Schema.String,
  reason: Schema.String,
  quarantinedAt: Schema.String,
  expiresAt: Schema.String,
  ageDays: Schema.Number,
  outcome: AttemptOutcome,
  blocking: Schema.Boolean,
  consecutivePasses: Schema.Number,
  distinctPassHashes: Schema.Number,
  requiredPasses: Schema.Number,
  requiredHashes: Schema.Number,
  consecutiveFailures: Schema.Number,
  note: Schema.optionalKey(Schema.String),
});
export type QuarantinedFileOutcome = typeof QuarantinedFileOutcome.Type;

export const QuarantineFileRequest = Schema.Struct({
  file: Schema.String,
  runner: Schema.optionalKey(RunnerKind),
  reason: Schema.String,
  owner: Schema.optionalKey(Schema.String),
});
export type QuarantineFileRequest = typeof QuarantineFileRequest.Type;

export const UnquarantineFileRequest = Schema.Struct({
  file: Schema.String,
  runner: Schema.optionalKey(RunnerKind),
});
export type UnquarantineFileRequest = typeof UnquarantineFileRequest.Type;

export const UnquarantineFileResponse = Schema.Struct({
  removed: Schema.Boolean,
  file: Schema.String,
  runner: RunnerKind,
});
export type UnquarantineFileResponse = typeof UnquarantineFileResponse.Type;

export const QuarantineListResponse = Schema.Struct({
  repoId: Schema.String,
  entries: Schema.Array(QuarantineEntry),
});
export type QuarantineListResponse = typeof QuarantineListResponse.Type;

export const ShardResult = Schema.Struct({
  shardIndex: Schema.Number,
  shardCount: Schema.Number,
  files: Schema.Array(Schema.String),
  ok: Schema.Boolean,
  exitCode: Schema.Number,
  cached: Schema.Boolean,
  cacheKey: Schema.String,
  passed: Schema.Number,
  failed: Schema.Number,
  skipped: Schema.Number,
  durationMs: Schema.Number,
  isolation: IsolationMode,
  stdout: Schema.String,
  stderr: Schema.String,
  /** Each test case, for runners that report them (bun). Absent when the report was unreadable. */
  tests: Schema.optionalKey(Schema.Array(TestCaseResult)),
  /**
   * Set on every shard that is not ok. A red is rerun (up to twice, same files, fresh sandbox)
   * only when in doubt: a file has flake history, or passed on the green parent revision. A
   * `flaky` shard stays `ok: false`; testfaf already reran it, so the caller should not.
   */
  flakeStatus: Schema.optionalKey(FlakeStatus),
  /** Each execution of the shard in order, e.g. `["fail", "pass"]`. `durationMs` sums them all. */
  attempts: Schema.optionalKey(Schema.Array(AttemptOutcome)),
  /**
   * Phase timestamps, in ms since the `run_test` call began. `dispatchedAt`: handed to the
   * backend (or looked up in the cache). `readyAt`: the isolation is up (process spawned,
   * microVM restored); not reported by `cloudflare`. `workStartAt`: test work began, from the
   * runner's own per-file times (`bun`, `vitest`, `go-test`); startup is `workStartAt −
   * dispatchedAt`. `endAt`: the result is back.
   */
  dispatchedAt: Schema.Number,
  readyAt: Schema.optionalKey(Schema.Number),
  workStartAt: Schema.optionalKey(Schema.Number),
  endAt: Schema.Number,
  /** On a cache hit, the shard's original `durationMs` (`durationMs` itself is 0). */
  cachedFromMs: Schema.optionalKey(Schema.Number),
});
export type ShardResult = typeof ShardResult.Type;

/**
 * How even a suite's executed shards were, each timed `endAt − dispatchedAt`. Absent when every
 * shard came from the cache.
 */
export const Imbalance = Schema.Struct({
  /** Slowest shard over the mean shard; 1 is perfectly even. */
  maxOverMean: Schema.Number,
  /** `N · max − Σ shard ms`: shard time spent waiting on the slowest shard. */
  tailWasteMs: Schema.Number,
  /**
   * The longest single file, when the runner reported per-file times. No split beats it, so
   * imbalance near it is fixed by fewer shards or a split file, not by repartitioning.
   */
  floorMs: Schema.optionalKey(Schema.Number),
});
export type Imbalance = typeof Imbalance.Type;

/**
 * How a run chose its tests. `full`: every test of the suite. `graph`: the tests the import
 * graph says the change can reach. `unchanged`: none, because nothing changed since the last
 * green run. `files`: the files the caller named.
 */
export const SelectionCoverage = Schema.Literals(["full", "graph", "unchanged", "files"]);
export type SelectionCoverage = typeof SelectionCoverage.Type;

export const Selection = Schema.Struct({
  coverage: SelectionCoverage,
  /** Why these tests, in words, e.g. "Imports are not traced for playwright; running all tests". */
  reason: Schema.String,
});
export type Selection = typeof Selection.Type;

/** Fail-before label of one test. Analytics only: it never affects `ok`. */
export const TestVerdict = Schema.Literals([
  "fails_correctly",
  "passes_on_both",
  "fails_wrong_reason",
  "errors_on_before",
  "fails_after",
  "flaky_on_before",
]);
export type TestVerdict = typeof TestVerdict.Type;

export const FailBeforeConfidence = Schema.Literals(["high", "medium", "low"]);
export type FailBeforeConfidence = typeof FailBeforeConfidence.Type;

export const FailBeforeTest = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  verdict: TestVerdict,
  confidence: FailBeforeConfidence,
  /** The test on before, or null when it did not run there (its file did not load). */
  before: Schema.NullOr(
    Schema.Struct({
      status: TestCaseStatus,
      kind: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
      file: Schema.String,
      line: Schema.optionalKey(Schema.Number),
    }),
  ),
  after: Schema.Struct({ status: TestCaseStatus }),
  reason: Schema.String,
});
export type FailBeforeTest = typeof FailBeforeTest.Type;

/**
 * Why no test was judged. `no_source_change`: only tests changed. `unsupported_runner`: the
 * runner reports no per-test results yet. `before_run_failed`: the run on before could not
 * be made; `message` says why.
 */
export const FailBeforeSkip = Schema.Literals(["no_source_change", "unsupported_runner", "before_run_failed"]);
export type FailBeforeSkip = typeof FailBeforeSkip.Type;

/**
 * Set when the run selected a test file that changed since before (the last green revision of
 * the runner, else the upload). The changed tests also ran on an overlay of before's source
 * with after's tests, and each gets a verdict. Analytics only: it never affects `ok`.
 */
export const FailBefore = Schema.Struct({
  /** The revision taken as the build without the fix. */
  before: Schema.String,
  /** The synthetic revision the tests ran on before: before's source plus these tests. */
  overlayRevisionId: Schema.optionalKey(Schema.String),
  /** Changed tests and test-support files (snapshots excluded). */
  testDelta: Schema.Array(Schema.String),
  /** Every other changed file. */
  srcDelta: Schema.Array(Schema.String),
  skipped: Schema.optionalKey(FailBeforeSkip),
  message: Schema.optionalKey(Schema.String),
  tests: Schema.Array(FailBeforeTest),
});
export type FailBefore = typeof FailBefore.Type;

/** One suite's part of a run: its own selection, counts and shards. */
export const SuiteRunResult = Schema.Struct({
  runner: RunnerKind,
  ok: Schema.Boolean,
  /** Why the suite is not ok, when no failing test explains it. */
  message: Schema.optionalKey(Schema.String),
  passed: Schema.Number,
  failed: Schema.Number,
  skipped: Schema.Number,
  totalTestsSelected: Schema.Number,
  totalTestsInRepo: Schema.Number,
  selection: Selection,
  cachedShards: Schema.Number,
  executedShards: Schema.Number,
  summedShardMs: Schema.Number,
  shards: Schema.Array(ShardResult),
  /**
   * Ids (`file::describe > … > name`) of the tests that failed, at most 200, from the shards'
   * `tests`. Absent when the list would be incomplete: a failing shard has no test cases (a
   * timeout, an unreadable report, or a runner that does not report them: only bun, vitest,
   * pytest and rstest do). `[]` means every test that ran is known and none failed.
   */
  failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
  imbalance: Schema.optionalKey(Imbalance),
  /**
   * Set on a failing unfiltered `all` run when an earlier `affected` run of the same revision
   * was green: `files` are test files that run skipped and that sit in a failing shard here.
   */
  escape: Schema.optionalKey(
    Schema.Struct({ affectedRunId: Schema.String, files: Schema.Array(Schema.String) }),
  ),
  /** Outcomes of quarantined files (or entries that exited, expired, or were ejected on this run). */
  quarantined: Schema.optionalKey(Schema.Array(QuarantinedFileOutcome)),
  failBefore: Schema.optionalKey(FailBefore),
});
export type SuiteRunResult = typeof SuiteRunResult.Type;

export const RunTestResponse = Schema.Struct({
  runId: Schema.String,
  workspaceId: Schema.String,
  revisionId: Schema.String,
  runner: RunnerKind,
  isolation: IsolationMode,
  mode: RunMode,
  ok: Schema.Boolean,
  /** Why the run is not ok, when no failing test explains it. */
  message: Schema.optionalKey(Schema.String),
  passed: Schema.Number,
  failed: Schema.Number,
  skipped: Schema.Number,
  totalTestsSelected: Schema.Number,
  totalTestsInRepo: Schema.Number,
  /** How the primary suite chose its tests; `suites[]` has each suite's own. */
  selection: Selection,
  cachedShards: Schema.Number,
  executedShards: Schema.Number,
  wallTimeMs: Schema.Number,
  summedShardMs: Schema.Number,
  /** Every suite's shards, in suite order. */
  shards: Schema.Array(ShardResult),
  /**
   * Ids (`file::describe > … > name`) of the tests that failed, at most 200, from every suite's
   * shards. Absent when the list would be incomplete: a failing shard has no test cases (a
   * timeout, an unreadable report, or a runner that does not report them: only bun, vitest,
   * pytest and rstest do). `[]` means every test that ran is known and none failed.
   */
  failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The primary suite's `imbalance`; `suites[]` has each suite's own (suites run one after another). */
  imbalance: Schema.optionalKey(Imbalance),
  /**
   * Each suite that ran, primary first. `mode: "all"` and `"affected"` run every detected suite
   * whose test files no earlier suite owns, unless a runner was chosen; the fields above sum them.
   */
  suites: Schema.Array(SuiteRunResult),
  /** The primary suite's `failBefore`. Analytics only: it never affects `ok`. */
  failBefore: Schema.optionalKey(FailBefore),
  /** Outcomes of quarantined files across all suites in this run. */
  quarantined: Schema.optionalKey(Schema.Array(QuarantinedFileOutcome)),
  /** Top-level warnings (e.g. quarantine budget exceeded). */
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * On `mode: "all"`: findings since the last green revision before this one (else the upload),
   * the red -> test-only edit -> green trajectory, count drops against that revision's last full
   * run, and a `filter` narrowing the gate.
   */
  integrity: Schema.optionalKey(Integrity),
});
export type RunTestResponse = typeof RunTestResponse.Type;

/** Only whole-workspace modes: the diff decides which tests matter, not a file list. */
export const SendCodeDiffMode = Schema.Literals(["affected", "all"]);
export type SendCodeDiffMode = typeof SendCodeDiffMode.Type;

export const SendCodeDiffRequest = Schema.Struct({
  workspaceId: Schema.String,
  /** Unified git diff of app code and/or tests, applied onto a new revision. */
  diff: Schema.String,
  /** Revision to apply the diff onto (defaults to the workspace's latest revision). */
  baseRevisionId: Schema.optionalKey(Schema.String),
  /**
   * `"affected"` (default) runs every test the diff, or anything changed since the last
   * green run, can break. `"all"` runs the whole suite.
   */
  mode: Schema.optionalKey(SendCodeDiffMode),
  /** Substring or regex test-name filter passed to the runner. A filtered run never proves green. */
  filter: Schema.optionalKey(Schema.String),
  shards: Schema.optionalKey(Schema.Number),
  /** Runner for the new revision, kept by later edits. */
  runner: Schema.optionalKey(RunnerKind),
  isolation: Schema.optionalKey(IsolationMode),
  noCache: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.optionalKey(Schema.Number),
  /** See `RunTestRequest.externalRef`. */
  externalRef: Schema.optionalKey(Schema.String),
});
export type SendCodeDiffRequest = typeof SendCodeDiffRequest.Type;

export const SendCodeDiffResponse = Schema.Struct({
  workspaceId: Schema.String,
  /** The new revision holding the diff; pass it on to later calls as `baseRevisionId`. */
  revisionId: Schema.String,
  parentRevisionId: Schema.String,
  changedFiles: Schema.Array(Schema.String),
  deletedFiles: Schema.Array(Schema.String),
  /** Same as `run.ok`: true only when the selected tests ran and all passed. */
  ok: Schema.Boolean,
  /** Time to apply the diff, in milliseconds. */
  applyMs: Schema.Number,
  run: RunTestResponse,
  /** The diff's findings against its parent revision, plus the trajectory when the run is green. */
  integrity: Schema.optionalKey(Integrity),
});
export type SendCodeDiffResponse = typeof SendCodeDiffResponse.Type;

/** JS/TS mutation operator groups. Each mutates only tokens on changed lines. */
export const MutationOperator = Schema.Literals([
  /** `<` ↔ `<=`, `>` ↔ `>=` (binary, spaced, so generics are left alone). */
  "relational",
  /** `===` ↔ `!==`, `==` ↔ `!=`. */
  "equality",
  /** `+` ↔ `-`, `*` ↔ `/`, `%` → `*`, `+=` ↔ `-=`, `++` ↔ `--`. */
  "arithmetic",
  /** `&&` ↔ `||`, `??` → `&&`, a prefix `!` dropped. */
  "logical",
  /** `true` ↔ `false`, `0` → `1`, `1` → `0`, `n` → `n+1`, a non-empty string → `""`. */
  "literal",
  /** A call statement `foo(x);` → `;`, `return expr` → `return undefined`. */
  "statement",
]);
export type MutationOperator = typeof MutationOperator.Type;

export const MutateDiffRequest = Schema.Struct({
  workspaceId: Schema.String,
  /** Revision whose changed lines are mutated (defaults to the workspace's latest). */
  revisionId: Schema.optionalKey(Schema.String),
  /**
   * An ancestor revision to diff against (defaults to the parent). The changed lines are the
   * lines added or changed on the way from it to `revisionId`.
   */
  againstRevisionId: Schema.optionalKey(Schema.String),
  /** Operator groups to apply (defaults to all). */
  operators: Schema.optionalKey(Schema.Array(MutationOperator)),
  /** At most this many mutants run, spread evenly over the diff (default 200). */
  maxMutants: Schema.optionalKey(Schema.Number),
  /** When set (0–1), `ok` is false if the mutation score is below it. */
  minScore: Schema.optionalKey(Schema.Number),
  /** How many mutants run at once (defaults to the server's max concurrency). */
  concurrency: Schema.optionalKey(Schema.Number),
  isolation: Schema.optionalKey(IsolationMode),
  /** Per-mutant timeout in ms (default: 4× the baseline run plus 2 s, capped at the server's timeout). */
  timeoutMs: Schema.optionalKey(Schema.Number),
});
export type MutateDiffRequest = typeof MutateDiffRequest.Type;

/**
 * `killed`: some suite failed. `timeout`: the suite ran past the timeout, often a mutant-made
 * infinite loop; counted as killed. `survived`: every suite still passed.
 */
export const MutantStatus = Schema.Literals(["killed", "survived", "timeout"]);
export type MutantStatus = typeof MutantStatus.Type;

export const MutantResult = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
  operator: MutationOperator,
  original: Schema.String,
  replacement: Schema.String,
  /** The mutated line, trimmed. */
  mutatedLine: Schema.String,
  status: MutantStatus,
  durationMs: Schema.Number,
});
export type MutantResult = typeof MutantResult.Type;

export const MutatedHunk = Schema.Struct({
  file: Schema.String,
  /** Changed lines of the new file, inclusive. */
  startLine: Schema.Number,
  endLine: Schema.Number,
  /** Mutants run in this hunk (sampling may leave some out). */
  mutants: Schema.Number,
  killed: Schema.Number,
  survived: Schema.Number,
  /** `(killed + timeout) / mutants`, or null when no mutant ran here. */
  score: Schema.NullOr(Schema.Number),
  /** Mutants no test caught: each is a change to this hunk the tests would let through. */
  survivors: Schema.Array(MutantResult),
});
export type MutatedHunk = typeof MutatedHunk.Type;

export const MutateDiffResponse = Schema.Struct({
  workspaceId: Schema.String,
  revisionId: Schema.String,
  againstRevisionId: Schema.String,
  isolation: IsolationMode,
  /**
   * False when the unmutated revision fails its own tests (nothing can be scored), or when
   * `minScore` was given and the score is below it.
   */
  ok: Schema.Boolean,
  message: Schema.optionalKey(Schema.String),
  /** `(killed + timeout) / mutantsRun`, or null when no mutant ran. */
  score: Schema.NullOr(Schema.Number),
  /** Candidates that parsed and change the emitted JS. */
  mutantsGenerated: Schema.Number,
  mutantsRun: Schema.Number,
  killed: Schema.Number,
  survived: Schema.Number,
  timedOut: Schema.Number,
  /** Candidates dropped before running: did not parse, or emit the same JS as another. */
  droppedInvalid: Schema.Number,
  droppedEquivalent: Schema.Number,
  /** Changed files left out, with why (not JS/TS source, a test file, deleted). */
  skippedFiles: Schema.Array(Schema.Struct({ file: Schema.String, reason: Schema.String })),
  hunks: Schema.Array(MutatedHunk),
  /** The suites each mutant runs, whole. */
  runners: Schema.Array(RunnerKind),
  baselineMs: Schema.Number,
  /** Time spent preparing worker-slot forks and swapping mutated files in and out. */
  forkMs: Schema.Number,
  summedMutantMs: Schema.Number,
  wallTimeMs: Schema.Number,
});
export type MutateDiffResponse = typeof MutateDiffResponse.Type;

export const WorkspaceSummary = Schema.Struct({
  workspaceId: Schema.String,
  name: Schema.String,
  latestRevisionId: Schema.String,
  revisionCount: Schema.Number,
  snapshotHash: Schema.String,
  detected: DetectedRunner,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WorkspaceSummary = typeof WorkspaceSummary.Type;

export const HealthResponse = Schema.Struct({
  ok: Schema.Boolean,
  service: Schema.String,
  version: Schema.String,
  runtime: Schema.String,
  cpus: Schema.Number,
  defaultIsolation: IsolationMode,
  firecrackerAvailable: Schema.Boolean,
  cloudflareSandboxConfigured: Schema.Boolean,
  authEnabled: Schema.Boolean,
  workspaceCount: Schema.Number,
  cachedShardCount: Schema.Number,
});
export type HealthResponse = typeof HealthResponse.Type;

export const WorkspaceListResponse = Schema.Struct({
  workspaces: Schema.Array(WorkspaceSummary),
});
export type WorkspaceListResponse = typeof WorkspaceListResponse.Type;

export const DeleteWorkspaceResponse = Schema.Struct({
  deleted: Schema.Boolean,
  workspaceId: Schema.String,
});
export type DeleteWorkspaceResponse = typeof DeleteWorkspaceResponse.Type;
