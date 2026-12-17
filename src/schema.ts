import * as Schema from "effect/Schema";

export const RunnerKind = Schema.Literals([
  "bun",
  "vitest",
  "playwright",
  "jest",
  "node-test",
  "pytest",
  "cargo-nextest",
  "cargo-test",
  "go-test",
  "gradle",
  "maven",
  "ctest",
  "gtest",
  "zig-test",
  "dotnet-test",
  "rspec",
  "phpunit",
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

export const ModifyTestResponse = Schema.Struct({
  workspaceId: Schema.String,
  revisionId: Schema.String,
  parentRevisionId: Schema.String,
  snapshotHash: Schema.String,
  changedFiles: Schema.Array(Schema.String),
  deletedFiles: Schema.Array(Schema.String),
  detected: DetectedRunner,
  durationMs: Schema.Number,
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
  /** Number of parallel shards (defaults to auto based on test count & CPUs). */
  shards: Schema.optionalKey(Schema.Number),
  /** Explicit runner override; otherwise uses detected runner. */
  runner: Schema.optionalKey(RunnerKind),
  /** Isolation backend (`"process"` default, `"namespace"`, or `"firecracker"`). */
  isolation: Schema.optionalKey(IsolationMode),
  /** Disable content-addressed shard result cache. */
  noCache: Schema.optionalKey(Schema.Boolean),
  /** Per-shard timeout in milliseconds (default 60000). */
  timeoutMs: Schema.optionalKey(Schema.Number),
});
export type RunTestRequest = typeof RunTestRequest.Type;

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
});
export type ShardResult = typeof ShardResult.Type;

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
  cachedShards: Schema.Number,
  executedShards: Schema.Number,
  wallTimeMs: Schema.Number,
  summedShardMs: Schema.Number,
  shards: Schema.Array(ShardResult),
});
export type RunTestResponse = typeof RunTestResponse.Type;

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
