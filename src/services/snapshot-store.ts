import { Database } from "bun:sqlite";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestfafConfig, type TestfafConfigData } from "../config.ts";
import {
  InvalidInputError,
  InvalidPathError,
  PatchApplyError,
  RevisionNotFound,
  SnapshotStoreError,
  WorkspaceNotFound,
} from "../errors.ts";
import type {
  DetectedRunner,
  DetectedSuite,
  IsolationMode,
  QuarantineEntry,
  QuarantineStatus,
  RunMode,
  RunnerKind,
  SelectionCoverage,
  UnquarantineResponse,
  WorkspaceSummary,
} from "../schema.ts";
import { RunnerDetector } from "./detector.ts";
import { WHOLE_PROJECT } from "./rstest.ts";
import { isBloodRoot } from "./blood.ts";
import { computeSnapshotHash } from "./fingerprint.ts";

/** One suite's part of a `run_test` call, as kept in the `runs` table. */
export interface RunRecord {
  readonly runId: string;
  readonly workspaceId: string;
  readonly revisionId: string;
  readonly snapshotHash: string;
  readonly runner: RunnerKind;
  readonly mode: RunMode;
  readonly isolation: IsolationMode;
  /** A test-name filter was passed. */
  readonly filtered: boolean;
  readonly ok: boolean;
  readonly coverage: SelectionCoverage;
  readonly reason: string;
  /** The test files the run selected. */
  readonly selected: ReadonlyArray<string>;
  /** Test files an earlier green `affected` run of the revision skipped that fail here; see `escape`. */
  readonly escaped: ReadonlyArray<string>;
  readonly totalTests: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface RevisionRecord {
  readonly workspaceId: string;
  readonly revisionId: string;
  readonly parentRevisionId: string | null;
  readonly rootDir: string;
  readonly snapshotHash: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly detected: DetectedRunner;
  readonly createdAt: string;
}

/**
 * A git URL as `host/path`: no scheme, user or credentials, no trailing `/` or `.git`, and the
 * host in lower case. `git@host:owner/repo` and `https://host/owner/repo` give the same answer.
 * A local path or `file://` URL gives the path.
 */
export const normalizeGitUrl = (url: string): string => {
  const trimmed = url.trim();
  const tail = (s: string) => s.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const scp = trimmed.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/);
  if (scp && !/^[a-z]+:\/\//i.test(trimmed)) return `${scp[1]!.toLowerCase()}/${tail(scp[2]!.replace(/^\/+/, ""))}`;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") return tail(decodeURIComponent(parsed.pathname));
    return `${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ""}${tail(parsed.pathname)}`;
  } catch {
    return tail(trimmed);
  }
};

/**
 * A project's identity across uploads, so per-file durations outlive workspace GC: the
 * explicit `repo` field of `upload_test`, else the normalized `gitUrl`, else the upload name.
 */
export const repoIdFor = (opts: { readonly repo?: string; readonly gitUrl?: string; readonly name: string }): string => {
  const repo = opts.repo?.trim();
  if (repo) return repo;
  if (opts.gitUrl?.trim()) return normalizeGitUrl(opts.gitUrl);
  return opts.name;
};

export interface SnapshotStoreService {
  readonly createWorkspace: (opts: {
    readonly name?: string;
    /** Explicit `repoId`; see `repoIdFor`. */
    readonly repo?: string;
    readonly files?: Record<string, string>;
    readonly sourceDir?: string;
    readonly gitUrl?: string;
    readonly ref?: string;
    readonly runnerOverride?: RunnerKind;
  }) => Effect.Effect<
    {
      readonly workspaceId: string;
      readonly revision: RevisionRecord;
      readonly name: string;
      readonly repoId: string;
      readonly fileCount: number;
    },
    InvalidInputError | InvalidPathError | SnapshotStoreError
  >;

  readonly modifyWorkspace: (opts: {
    readonly workspaceId: string;
    readonly baseRevisionId?: string;
    readonly files?: Record<string, string>;
    readonly deletePaths?: ReadonlyArray<string>;
    readonly patch?: string;
    readonly runnerOverride?: RunnerKind;
  }) => Effect.Effect<
    {
      readonly revision: RevisionRecord;
      readonly parentRevisionId: string;
      readonly changedFiles: Array<string>;
      readonly deletedFiles: Array<string>;
    },
    | WorkspaceNotFound
    | RevisionNotFound
    | InvalidInputError
    | InvalidPathError
    | PatchApplyError
    | SnapshotStoreError
  >;

  readonly getRevision: (
    workspaceId: string,
    revisionId?: string,
  ) => Effect.Effect<RevisionRecord, WorkspaceNotFound | RevisionNotFound>;

  /** The workspace's `repoId`, which keys its per-file durations. */
  readonly repoIdOf: (workspaceId: string) => Effect.Effect<string, WorkspaceNotFound>;

  /**
   * Every file changed since the closest ancestor (or this revision itself) where
   * all tests passed under `runner`, or null when no ancestor ever passed under it.
   */
  readonly changesSinceGreen: (
    revision: RevisionRecord,
    runner: RunnerKind,
  ) => Effect.Effect<ReadonlyArray<string> | null>;

  /**
   * The build without the fix, for fail-before: the closest strict ancestor that is green for
   * `runner`, else the upload. `delta` is every file changed from there to `revision`. Null
   * for the upload itself, which has nothing before it.
   */
  readonly beforeRevision: (
    revision: RevisionRecord,
    runner: RunnerKind,
  ) => Effect.Effect<{ readonly before: RevisionRecord; readonly delta: ReadonlyArray<string> } | null>;

  /**
   * A synthetic revision: `before` with `after`'s copy of `paths` laid over it (a path gone
   * from `after` is removed). It never becomes latest and is not counted as a revision of the
   * workspace. The same `before`, `after` and `key` give back the same overlay.
   */
  readonly forkOverlay: (opts: {
    readonly before: RevisionRecord;
    readonly after: RevisionRecord;
    readonly paths: ReadonlyArray<string>;
    /** What else decided `paths`, such as the runner. */
    readonly key: string;
  }) => Effect.Effect<RevisionRecord, SnapshotStoreError>;

  /** A remembered fail-before result for `key`, if any. */
  readonly getFailBeforeMemo: (key: string) => Effect.Effect<unknown>;
  readonly putFailBeforeMemo: (key: string, workspaceId: string, value: unknown) => Effect.Effect<void>;

  /** Records that every test of this revision is known to pass under `runner`. */
  readonly markGreen: (revision: RevisionRecord, runner: RunnerKind) => Effect.Effect<void>;

  /** Forgets that this revision was green under `runner`: a full run of it failed. */
  readonly unmarkGreen: (revision: RevisionRecord, runner: RunnerKind) => Effect.Effect<void>;

  /** Whether this revision is proven green under `runner`. */
  readonly isGreen: (revisionId: string, runner: RunnerKind) => Effect.Effect<boolean>;

  /**
   * Test files that escaped an `affected` selection of `runner` on this revision or on an
   * ancestor since the closest green one: the same chain `changesSinceGreen` walks.
   */
  readonly escapedSinceGreen: (revision: RevisionRecord, runner: RunnerKind) => Effect.Effect<Array<string>>;

  /**
   * Flake history: the subset of `files` that have flipped red to green on a rerun of the same
   * content in any upload of this `repoId` under `runner`.
   */
  readonly flakyFiles: (
    repoId: string,
    runner: RunnerKind,
    files: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlySet<string>>;

  /** Records a red-to-green flip of a shard holding `files` (file-level, so every file of it). */
  readonly recordFlip: (
    repoId: string,
    runner: RunnerKind,
    files: ReadonlyArray<string>,
    opts?: { readonly snapshotHash?: string; readonly runId?: string },
  ) => Effect.Effect<void>;

  /**
   * Records a pass or fail outcome for each file on a `snapshotHash`. When the outcome flips
   * from the previous recorded outcome on the same hash, records a flip and auto-proposes
   * quarantine once flips reach `quarantineFlipThreshold` within `quarantineFlipWindowDays`.
   */
  readonly recordFileOutcome: (opts: {
    readonly repoId: string;
    readonly runner: RunnerKind;
    readonly files: ReadonlyArray<string>;
    readonly snapshotHash: string;
    readonly runId: string;
    readonly outcome: "pass" | "fail";
  }) => Effect.Effect<void>;

  /** Updates consecutive-pass tracking for an actively quarantined file; exits quarantine once threshold is met. */
  readonly recordQuarantinedOutcome: (opts: {
    readonly repoId: string;
    readonly runner: RunnerKind;
    readonly file: string;
    readonly snapshotHash: string;
    readonly passed: boolean;
  }) => Effect.Effect<void>;

  /** Active (non-expired, admin-approved) quarantined files for a repo and runner, keyed by file path. */
  readonly activeQuarantinedFiles: (
    repoId: string,
    runner: RunnerKind,
  ) => Effect.Effect<ReadonlyMap<string, QuarantineEntry>>;

  /** Applies file-level quarantine (admin-only at the API boundary). */
  readonly quarantineFile: (opts: {
    readonly repoId: string;
    readonly runner: RunnerKind;
    readonly file: string;
    readonly reason: string;
  }) => Effect.Effect<QuarantineEntry, InvalidInputError | InvalidPathError>;

  /** Removes a file from quarantine (or dismisses a proposal). */
  readonly unquarantineFile: (opts: {
    readonly repoId: string;
    readonly runner: RunnerKind;
    readonly file: string;
    readonly reason: string;
  }) => Effect.Effect<UnquarantineResponse, InvalidInputError | InvalidPathError>;

  /** Lists quarantined and proposed files, optionally filtered by repoId, runner, and status. */
  readonly listQuarantined: (opts?: {
    readonly repoId?: string;
    readonly runner?: RunnerKind;
    readonly status?: QuarantineStatus;
  }) => Effect.Effect<Array<QuarantineEntry>>;

  /** Appends one suite's part of a `run_test` call to the `runs` log. */
  readonly recordRun: (run: RunRecord) => Effect.Effect<void>;

  /** The latest green, unfiltered `affected` run of `runner` on this revision, if any. */
  readonly lastGreenAffectedRun: (
    revisionId: string,
    runner: RunnerKind,
  ) => Effect.Effect<{ readonly runId: string; readonly selected: ReadonlyArray<string> } | null>;

  /** The revision and its ancestors back to the upload, newest first. */
  readonly revisionChain: (revision: RevisionRecord) => Effect.Effect<Array<RevisionRecord>>;

  /** Every logged run row of a revision, one per suite, newest first. */
  readonly runsOf: (revisionId: string) => Effect.Effect<Array<RunRecord>>;

  readonly getWorkspaceSummary: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceSummary, WorkspaceNotFound>;

  readonly listWorkspaces: () => Effect.Effect<Array<WorkspaceSummary>>;

  readonly deleteWorkspace: (
    workspaceId: string,
  ) => Effect.Effect<{ readonly deleted: boolean; readonly workspaceId: string }, WorkspaceNotFound>;

  readonly countWorkspaces: () => Effect.Effect<number>;
}

export class SnapshotStore extends Context.Service<
  SnapshotStore,
  SnapshotStoreService
>()("SnapshotStore") {}

export const safeRelativePath = (
  rawPath: string,
): Effect.Effect<string, InvalidPathError> => {
  const normalized = Path.posix.normalize(rawPath.replace(/\\/g, "/"));
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized === ".."
  ) {
    return Effect.fail(
      new InvalidPathError({
        path: rawPath,
        reason: "Path must be a clean relative path inside the workspace",
      }),
    );
  }
  return Effect.succeed(normalized);
};

// Python trusts a compiled copy when the file's size and second match, so a quick edit would be missed.
const SKIP_COPY_ENTRIES = new Set([".git", ".testfaf", "__pycache__"]);
const SYMLINK_HEAVY_DIRS = new Set(["node_modules", ".venv", "venv", ".pixi", "target", "build"]);

/** Where `link` points, as a path inside `root`, or null when it leads outside. */
const targetInside = (root: string, link: string): string | null => {
  const target = Path.resolve(Path.dirname(link), Fs.readlinkSync(link));
  for (const base of new Set([root, Fs.realpathSync(root)])) {
    const rel = Path.relative(base, target);
    if (rel !== ".." && !rel.startsWith(`..${Path.sep}`) && !Path.isAbsolute(rel)) return rel;
  }
  return null;
};

/**
 * Fast CoW-like workspace clone: hardlinks regular files, symlinks read-only heavy
 * dependency dirs (`node_modules`, `.venv`, `target`) to avoid duplicating tens of
 * thousands of files on every snapshot/revision. `copy` is for the user's own folder: a
 * hardlink to it would let a later save there change the revision.
 *
 * A link from one part of the project to another, such as a monorepo package inside
 * `node_modules`, leads to the same part of the clone, never back to the original.
 */
export const cloneDirFast = (
  srcRoot: string,
  dstRoot: string,
  copy = false,
): void => {
  const cloneLink = (src: string, dst: string) => {
    const inside = targetInside(srcRoot, src);
    const target =
      inside === null
        ? Path.resolve(Path.dirname(src), Fs.readlinkSync(src))
        : Path.relative(Path.dirname(dst), Path.join(dstRoot, inside)) || ".";
    Fs.symlinkSync(target, dst);
  };
  /** A link into the project, other than into the heavy folder `heavy` it sits in. */
  const isProjectLink = (link: string, heavy: string): boolean => {
    const inside = targetInside(srcRoot, link);
    if (inside === null) return false;
    const rel = Path.relative(Path.relative(srcRoot, heavy), inside);
    return rel === ".." || rel.startsWith(`..${Path.sep}`);
  };
  /**
   * Folders that hold packages or commands (`node_modules`, a scope such as `@me`, `.bin`),
   * not one package. Inside anything else, pnpm's `.pnpm` store included, only its own
   * `node_modules` can link back into the project, so nothing else there is searched.
   */
  const isGroup = (dir: string) => {
    const name = Path.basename(dir);
    return name === "node_modules" || name === ".bin" || name.startsWith("@") || SYMLINK_HEAVY_DIRS.has(name);
  };
  const searched = new Map<string, boolean>();
  const hasProjectLinks = (dir: string, heavy: string): boolean => {
    if (!isGroup(dir)) {
      const nested = Path.join(dir, "node_modules");
      return Fs.existsSync(nested) && hasProjectLinks(nested, heavy);
    }
    let has = searched.get(dir);
    if (has === undefined) {
      has = Fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
        const path = Path.join(dir, entry.name);
        return entry.isSymbolicLink() ? isProjectLink(path, heavy) : entry.isDirectory() && hasProjectLinks(path, heavy);
      });
      searched.set(dir, has);
    }
    return has;
  };

  /** Links a heavy folder as a whole, or entry by entry where some lead back into the project. */
  const linkHeavy = (srcDir: string, dstDir: string, heavy = srcDir) => {
    if (!hasProjectLinks(srcDir, heavy)) {
      Fs.symlinkSync(Path.resolve(srcDir), dstDir);
      return;
    }
    Fs.mkdirSync(dstDir);
    for (const entry of Fs.readdirSync(srcDir, { withFileTypes: true })) {
      const src = Path.join(srcDir, entry.name);
      const dst = Path.join(dstDir, entry.name);
      if (entry.isSymbolicLink()) cloneLink(src, dst);
      else if (entry.isDirectory() && (isGroup(srcDir) || entry.name === "node_modules")) linkHeavy(src, dst, heavy);
      else if (entry.isDirectory()) Fs.symlinkSync(Path.resolve(src), dst);
      else if (entry.isFile()) Fs.copyFileSync(src, dst, Fs.constants.COPYFILE_FICLONE);
    }
  };

  /** Lake runs git in its packages, so they are linked whole, `.git` included. */
  const linkLakePackages = (srcDir: string, dstDir: string) => {
    Fs.mkdirSync(dstDir);
    for (const entry of Fs.readdirSync(srcDir, { withFileTypes: true })) {
      const src = Path.join(srcDir, entry.name);
      if (entry.isSymbolicLink()) cloneLink(src, Path.join(dstDir, entry.name));
      else if (entry.isDirectory()) Fs.symlinkSync(Path.resolve(src), Path.join(dstDir, entry.name));
    }
  };

  const clone = (srcDir: string, dstDir: string, copy: boolean) => {
    Fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of Fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_COPY_ENTRIES.has(entry.name)) continue;
      // SwiftPM's build folder: it can't be used from another path, and testfaf builds in its own.
      if (entry.name === ".build" && Fs.existsSync(Path.join(srcDir, "Package.swift"))) continue;
      // Blood's build folder: every local run rewrites it, and testfaf builds in its own.
      if (entry.name === ".blood" && isBloodRoot(srcDir)) continue;
      const src = Path.join(srcDir, entry.name);
      const dst = Path.join(dstDir, entry.name);
      if (entry.isSymbolicLink()) {
        cloneLink(src, dst);
      } else if (entry.isDirectory()) {
        const inLake = Path.relative(srcRoot, srcDir).split(Path.sep).includes(".lake");
        if (entry.name === "packages" && Path.basename(srcDir) === ".lake") linkLakePackages(src, dst);
        else if (!inLake && SYMLINK_HEAVY_DIRS.has(entry.name)) linkHeavy(src, dst);
        // Each revision needs Lake's build files to itself: some versions of Lake write them in place.
        else clone(src, dst, copy || entry.name === ".lake");
      } else if (entry.isFile()) {
        if (copy) {
          Fs.copyFileSync(src, dst, Fs.constants.COPYFILE_FICLONE);
          continue;
        }
        try {
          Fs.linkSync(src, dst);
        } catch {
          Fs.copyFileSync(src, dst);
        }
      }
    }
  };
  clone(srcRoot, dstRoot, copy);
};

/**
 * Makes sure a change to `rel` stays inside `rootDir`. Heavy folders such as `build` are links
 * to an earlier revision or to the user's own folder, so writing through one would change
 * files that are not ours. Each such folder on the way becomes a real one: its files are
 * copied and its subfolders linked. Links within the project are simply followed, and the
 * path returned is where the change really lands, such as `packages/lib/x.js` for
 * `node_modules/@me/lib/x.js`.
 */
const ownPath = (rootDir: string, rel: string): string => {
  const root = Fs.realpathSync(rootDir);
  const parts = rel.split("/");
  let dir = root;
  const landed = () => Path.relative(root, Path.join(dir, ...parts)).split(Path.sep).join("/");
  while (parts.length > 1) {
    dir = Path.join(dir, parts.shift()!);
    const stat = Fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return landed();
    if (!stat.isSymbolicLink()) continue;
    const target = Fs.realpathSync(dir);
    if (!Fs.statSync(target).isDirectory()) return rel;
    if (target === root || target.startsWith(root + Path.sep)) {
      dir = target;
      continue;
    }
    Fs.unlinkSync(dir);
    Fs.mkdirSync(dir);
    for (const entry of Fs.readdirSync(target, { withFileTypes: true })) {
      const src = Path.join(target, entry.name);
      const dst = Path.join(dir, entry.name);
      if (entry.isFile()) Fs.copyFileSync(src, dst, Fs.constants.COPYFILE_FICLONE);
      else if (entry.isDirectory()) Fs.symlinkSync(src, dst);
      else if (entry.isSymbolicLink()) Fs.symlinkSync(Path.resolve(target, Fs.readlinkSync(src)), dst);
    }
  }
  return landed();
};

/** `ownPath` as an effect: a path through a broken link is the caller's mistake. */
const own = (
  rootDir: string,
  rel: string,
): Effect.Effect<string, InvalidPathError | SnapshotStoreError> =>
  Effect.try({
    try: () => ownPath(rootDir, rel),
    catch: (e) =>
      (e as NodeJS.ErrnoException).code === "ENOENT"
        ? new InvalidPathError({ path: rel, reason: "Path goes through a broken link" })
        : new SnapshotStoreError({
            operation: "ownPath",
            message: e instanceof Error ? e.message : String(e),
          }),
  });

/** Every path a git diff touches, including deleted, renamed and mode-only files. */
export const pathsInPatch = (patch: string): ReadonlyArray<string> => {
  const paths = new Set<string>();
  const add = (p: string | undefined) => {
    const path = p?.trim();
    if (path && path !== "/dev/null") paths.add(path);
  };
  for (const m of patch.matchAll(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/gm)) add(m[1]);
  for (const m of patch.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) add(m[1]);
  // Same name on both sides: covers mode-only and binary changes, which have no ---/+++ lines.
  for (const m of patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)) add(m[1]);
  return [...paths];
};
const runCmdSync = (
  cmd: ReadonlyArray<string>,
  cwd?: string,
  stdinText?: string,
): { exitCode: number; stdout: string; stderr: string } => {
  const proc = Bun.spawnSync([...cmd], {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(stdinText !== undefined ? { stdin: Buffer.from(stdinText, "utf-8") } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf-8"),
    stderr: proc.stderr.toString("utf-8"),
  };
};

interface WorkspaceRow {
  id: string;
  name: string;
  repo_id: string | null;
  latest_revision_id: string;
  created_at: string;
  updated_at: string;
}

interface RevisionRow {
  id: string;
  workspace_id: string;
  parent_revision_id: string | null;
  root_dir: string;
  snapshot_hash: string;
  changed_files_json: string;
  detected_json: string;
  created_at: string;
}

const rowToRevision = (row: RevisionRow): RevisionRecord => ({
  workspaceId: row.workspace_id,
  revisionId: row.id,
  parentRevisionId: row.parent_revision_id,
  rootDir: row.root_dir,
  snapshotHash: row.snapshot_hash,
  changedFiles: JSON.parse(row.changed_files_json) as Array<string>,
  detected: JSON.parse(row.detected_json) as DetectedRunner,
  createdAt: row.created_at,
});

interface RunRow {
  run_id: string;
  runner: string;
  workspace_id: string;
  revision_id: string;
  snapshot_hash: string;
  mode: string;
  isolation: string;
  filtered: number;
  ok: number;
  coverage: string;
  reason: string;
  selected_json: string;
  total_tests: number;
  passed: number;
  failed: number;
  skipped: number;
  started_at: string;
  finished_at: string;
  escaped_json: string | null;
}

const rowToRun = (row: RunRow): RunRecord => ({
  runId: row.run_id,
  workspaceId: row.workspace_id,
  revisionId: row.revision_id,
  snapshotHash: row.snapshot_hash,
  runner: row.runner as RunnerKind,
  mode: row.mode as RunMode,
  isolation: row.isolation as IsolationMode,
  filtered: row.filtered === 1,
  ok: row.ok === 1,
  coverage: row.coverage as SelectionCoverage,
  reason: row.reason,
  selected: JSON.parse(row.selected_json) as Array<string>,
  totalTests: row.total_tests,
  passed: row.passed,
  failed: row.failed,
  skipped: row.skipped,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  escaped: row.escaped_json ? (JSON.parse(row.escaped_json) as Array<string>) : [],
});

interface QuarantineRow {
  repo_id: string;
  runner: string;
  file: string;
  status: string;
  reason: string;
  evidence_run_ids_json: string;
  proposed_at: string | null;
  quarantined_at: string | null;
  expires_at: string | null;
  consecutive_passes: number;
  pass_hashes_json: string;
  updated_at: string;
}

const rowToQuarantineEntry = (row: QuarantineRow): QuarantineEntry => {
  const passHashes = JSON.parse(row.pass_hashes_json) as Array<string>;
  return {
    repoId: row.repo_id,
    runner: row.runner as RunnerKind,
    file: row.file,
    status: row.status as QuarantineStatus,
    reason: row.reason,
    evidenceRunIds: JSON.parse(row.evidence_run_ids_json) as Array<string>,
    ...(row.proposed_at !== null ? { proposedAt: row.proposed_at } : {}),
    ...(row.quarantined_at !== null ? { quarantinedAt: row.quarantined_at } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    consecutivePasses: row.consecutive_passes,
    passHashCount: passHashes.length,
    updatedAt: row.updated_at,
  };
};

export const openTestfafDb = (cfg: TestfafConfigData): Database => {
  Fs.mkdirSync(cfg.dataDir, { recursive: true });
  const db = new Database(Path.join(cfg.dataDir, "testfaf.db"), {
    create: true,
  });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      latest_revision_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      parent_revision_id TEXT,
      root_dir TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL,
      changed_files_json TEXT NOT NULL,
      detected_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_revisions_workspace
      ON revisions(workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS green_runs (
      revision_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      PRIMARY KEY (revision_id, runner)
    );

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL,
      mode TEXT NOT NULL,
      isolation TEXT NOT NULL,
      filtered INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      coverage TEXT NOT NULL,
      reason TEXT NOT NULL,
      selected_json TEXT NOT NULL,
      total_tests INTEGER NOT NULL,
      passed INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      skipped INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      escaped_json TEXT,
      PRIMARY KEY (run_id, runner)
    );

    CREATE INDEX IF NOT EXISTS idx_runs_revision
      ON runs(revision_id, runner, mode, finished_at);

    CREATE TABLE IF NOT EXISTS overlays (
      overlay_revision_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      before_revision_id TEXT NOT NULL,
      after_revision_id TEXT NOT NULL,
      overlay_key TEXT NOT NULL,
      UNIQUE (after_revision_id, before_revision_id, overlay_key)
    );

    CREATE TABLE IF NOT EXISTS fail_before_memo (
      memo_key TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Flake history, per repoId so it outlives workspaces (D3).
    CREATE TABLE IF NOT EXISTS flaky_files (
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      file TEXT NOT NULL,
      flips INTEGER NOT NULL,
      last_flip_at TEXT NOT NULL,
      PRIMARY KEY (repo_id, runner, file)
    );

    -- Append-only flip events for rolling-window auto-proposal (D7).
    CREATE TABLE IF NOT EXISTS flake_flips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      file TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL,
      run_id TEXT NOT NULL,
      flipped_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flake_flips_lookup
      ON flake_flips(repo_id, runner, file, flipped_at);

    -- Last observed outcome per (repo, runner, file, snapshot_hash) to detect same-hash flips across runs.
    CREATE TABLE IF NOT EXISTS file_hash_outcomes (
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      file TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL,
      last_outcome TEXT NOT NULL,
      last_run_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo_id, runner, file, snapshot_hash)
    );

    -- File-level quarantine and system auto-proposals, keyed by repoId so they outlive workspaces (D1, D3).
    CREATE TABLE IF NOT EXISTS quarantined_files (
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      file TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_run_ids_json TEXT NOT NULL,
      proposed_at TEXT,
      quarantined_at TEXT,
      expires_at TEXT,
      consecutive_passes INTEGER NOT NULL DEFAULT 0,
      pass_hashes_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo_id, runner, file)
    );

    -- LPT input: a moving average of each file's duration, per repoId and runner. Not a history.
    CREATE TABLE IF NOT EXISTS file_durations (
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      file TEXT NOT NULL,
      ema_ms REAL NOT NULL,
      samples INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo_id, runner, file)
    );

    -- The frozen split: the shard each file had last time, per repoId, runner and shard count.
    CREATE TABLE IF NOT EXISTS shard_layouts (
      repo_id TEXT NOT NULL,
      runner TEXT NOT NULL,
      shard_count INTEGER NOT NULL,
      file TEXT NOT NULL,
      shard_index INTEGER NOT NULL,
      PRIMARY KEY (repo_id, runner, shard_count, file)
    );

    CREATE TABLE IF NOT EXISTS shard_cache (
      cache_key TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  // Workspaces made before repoId existed are keyed by their name.
  const wsColumns = db.query("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>;
  if (!wsColumns.some((c) => c.name === "repo_id")) db.exec("ALTER TABLE workspaces ADD COLUMN repo_id TEXT");
  // Flake history used to be kept per workspace. Move it to the workspace's repoId (the same
  // fallback as repoIdOf); rows whose workspace is gone have no repo to move to.
  const flakyColumns = db.query("PRAGMA table_info(flaky_files)").all() as Array<{ name: string }>;
  if (flakyColumns.some((c) => c.name === "workspace_id")) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE flaky_files RENAME TO flaky_files_by_workspace;
        CREATE TABLE flaky_files (
          repo_id TEXT NOT NULL,
          runner TEXT NOT NULL,
          file TEXT NOT NULL,
          flips INTEGER NOT NULL,
          last_flip_at TEXT NOT NULL,
          PRIMARY KEY (repo_id, runner, file)
        );
        INSERT INTO flaky_files (repo_id, runner, file, flips, last_flip_at)
          SELECT COALESCE(w.repo_id, w.name), f.runner, f.file, SUM(f.flips), MAX(f.last_flip_at)
          FROM flaky_files_by_workspace f JOIN workspaces w ON w.id = f.workspace_id
          GROUP BY 1, 2, 3;
        DROP TABLE flaky_files_by_workspace;
      `);
    })();
  }
  // runs from before escapes were kept have no escaped_json.
  const runColumns = db.query("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
  if (!runColumns.some((c) => c.name === "escaped_json")) db.exec("ALTER TABLE runs ADD COLUMN escaped_json TEXT");
  // green_revisions had no runner; only the detected runner could write to it.
  const legacy = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'green_revisions'")
    .get();
  if (legacy) {
    db.transaction(() => {
      db.exec(`
        INSERT OR IGNORE INTO green_runs (revision_id, workspace_id, runner)
          SELECT g.revision_id, g.workspace_id, json_extract(r.detected_json, '$.kind')
          FROM green_revisions g JOIN revisions r ON r.id = g.revision_id
          WHERE json_extract(r.detected_json, '$.kind') IS NOT NULL;
        DROP TABLE green_revisions;
      `);
    })();
  }
  // Before user_version 1, a phpunit or pest run could be green though only some of its files had run
  // (see phpunit.ts, pest.ts), and `affected` runs skip what a green run is said to have covered.
  db.transaction(() => {
    const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (user_version < 1) db.exec("DELETE FROM green_runs WHERE runner IN ('phpunit', 'pest'); PRAGMA user_version = 1;");
    // Before 3, rstest's test files left out those only its config or the `test` script names. The
    // lists stored then are still run, so rstest now picks the files of those revisions itself.
    if (user_version < 3) {
      const update = db.query("UPDATE revisions SET detected_json = ?2 WHERE id = ?1");
      const rows = db.query(`SELECT id, detected_json FROM revisions WHERE detected_json LIKE '%"rstest"%'`).all();
      for (const { id, detected_json } of rows as Array<{ id: string; detected_json: string }>) {
        const whole = <S extends DetectedSuite>(suite: S): S =>
          suite.kind === "rstest" && !suite.testFiles.includes(WHOLE_PROJECT)
            ? { ...suite, testFiles: [WHOLE_PROJECT, ...suite.testFiles], supportsSharding: false }
            : suite;
        const detected = JSON.parse(detected_json) as DetectedRunner;
        update.run(id, JSON.stringify({ ...whole(detected), suites: detected.suites.map(whole) }));
      }
      db.exec("DELETE FROM green_runs WHERE runner = 'rstest'; PRAGMA user_version = 3;");
    }
  }).immediate();
  return db;
};

/** Revisions of a workspace, not counting fail-before overlays. */
const REVISION_COUNT = `SELECT COUNT(*) AS n FROM revisions WHERE workspace_id = ?1
  AND id NOT IN (SELECT overlay_revision_id FROM overlays WHERE workspace_id = ?1)`;

export class TestfafDb extends Context.Service<TestfafDb, Database>()(
  "TestfafDb",
) {}

export const TestfafDbLive = Layer.effect(
  TestfafDb,
  Effect.gen(function* () {
    const cfg = yield* TestfafConfig;
    return openTestfafDb(cfg);
  }),
);

export const LocalSnapshotStoreLive = Layer.effect(
  SnapshotStore,
  Effect.gen(function* () {
    const cfg = yield* TestfafConfig;
    const db = yield* TestfafDb;
    const detector = yield* RunnerDetector;
    const workspacesRoot = Path.join(cfg.dataDir, "workspaces");
    Fs.mkdirSync(workspacesRoot, { recursive: true });

    const service: SnapshotStoreService = {
      createWorkspace: (opts) =>
        Effect.gen(function* () {
          const sources = [opts.files, opts.sourceDir, opts.gitUrl].filter(
            (v) => v !== undefined,
          );
          if (sources.length === 0) {
            return yield* new InvalidInputError({
              message:
                "upload_test requires one of `files`, `sourceDir`, or `gitUrl`",
            });
          }

          const workspaceId = `ws_${Crypto.randomBytes(6).toString("hex")}`;
          const revisionId = `rev_${Crypto.randomBytes(6).toString("hex")}`;
          const revDir = Path.join(workspacesRoot, workspaceId, revisionId);
          Fs.mkdirSync(revDir, { recursive: true });

          const name =
            opts.name ??
            (opts.sourceDir
              ? Path.basename(Path.resolve(opts.sourceDir))
              : opts.gitUrl
                ? Path.basename(opts.gitUrl, ".git")
                : workspaceId);

          if (opts.sourceDir) {
            const absSrc = Path.resolve(opts.sourceDir);
            if (!Fs.existsSync(absSrc) || !Fs.statSync(absSrc).isDirectory()) {
              return yield* new InvalidInputError({
                message: `sourceDir does not exist or is not a directory: ${opts.sourceDir}`,
              });
            }
            yield* Effect.try({
              try: () => cloneDirFast(absSrc, revDir, true),
              catch: (e) =>
                new SnapshotStoreError({
                  operation: "cloneDirFast",
                  message: e instanceof Error ? e.message : String(e),
                }),
            });
          }

          if (opts.gitUrl) {
            const cloneArgs = [
              "git",
              "clone",
              "--depth",
              "1",
              ...(opts.ref ? ["--branch", opts.ref] : []),
              opts.gitUrl,
              revDir,
            ];
            const res = runCmdSync(cloneArgs);
            if (res.exitCode !== 0) {
              return yield* new SnapshotStoreError({
                operation: "git clone",
                message: res.stderr.trim() || `git clone failed (${res.exitCode})`,
              });
            }
            Fs.rmSync(Path.join(revDir, ".git"), { recursive: true, force: true });
          }

          if (opts.files) {
            for (const [rawPath, content] of Object.entries(opts.files)) {
              const safe = yield* safeRelativePath(rawPath);
              if (Buffer.byteLength(content, "utf-8") > cfg.maxInlineFileBytes) {
                return yield* new InvalidInputError({
                  message: `File ${safe} exceeds maxInlineFileBytes (${cfg.maxInlineFileBytes})`,
                });
              }
              const abs = Path.join(revDir, safe);
              Fs.mkdirSync(Path.dirname(abs), { recursive: true });
              Fs.writeFileSync(abs, content, "utf-8");
            }
          }

          const { hash: snapshotHash, fileCount } = computeSnapshotHash(revDir);
          const detected = yield* detector.detect(revDir, opts.runnerOverride);
          const now = new Date().toISOString();
          const repoId = repoIdFor({
            ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
            ...(opts.gitUrl !== undefined ? { gitUrl: opts.gitUrl } : {}),
            name,
          });

          db.query(
            `INSERT INTO workspaces (id, name, repo_id, latest_revision_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
          ).run(workspaceId, name, repoId, revisionId, now);

          db.query(
            `INSERT INTO revisions (id, workspace_id, parent_revision_id, root_dir, snapshot_hash, changed_files_json, detected_json, created_at)
             VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7)`,
          ).run(
            revisionId,
            workspaceId,
            revDir,
            snapshotHash,
            JSON.stringify([]),
            JSON.stringify(detected),
            now,
          );

          return {
            workspaceId,
            name,
            repoId,
            fileCount,
            revision: {
              workspaceId,
              revisionId,
              parentRevisionId: null,
              rootDir: revDir,
              snapshotHash,
              changedFiles: [],
              detected,
              createdAt: now,
            },
          };
        }),

      modifyWorkspace: (opts) =>
        Effect.gen(function* () {
          if (
            !opts.files &&
            (!opts.deletePaths || opts.deletePaths.length === 0) &&
            !opts.patch
          ) {
            return yield* new InvalidInputError({
              message:
                "modify_test requires at least one of `files`, `deletePaths`, or `patch`",
            });
          }

          const base = yield* service.getRevision(
            opts.workspaceId,
            opts.baseRevisionId,
          );

          const revisionId = `rev_${Crypto.randomBytes(6).toString("hex")}`;
          const revDir = Path.join(workspacesRoot, opts.workspaceId, revisionId);

          yield* Effect.try({
            try: () => cloneDirFast(base.rootDir, revDir),
            catch: (e) =>
              new SnapshotStoreError({
                operation: "forkRevision",
                message: e instanceof Error ? e.message : String(e),
              }),
          });

          // Nothing of a revision that failed half-way is left behind.
          return yield* Effect.gen(function* () {
            const changedSet = new Set<string>();
            const deletedSet = new Set<string>();

            if (opts.patch) {
              const landed = new Map<string, string>();
              for (const p of pathsInPatch(opts.patch)) {
                landed.set(p, yield* own(revDir, yield* safeRelativePath(p)));
              }
              const patchRes = runCmdSync(
                ["git", "apply", "--whitespace=nowarn", "-"],
                revDir,
                opts.patch,
              );
              if (patchRes.exitCode !== 0) {
                Fs.rmSync(revDir, { recursive: true, force: true });
                return yield* new PatchApplyError({
                  message: "Failed to apply unified diff patch",
                  stderr: patchRes.stderr.trim(),
                });
              }
              for (const p of pathsInPatch(opts.patch)) {
                const path = landed.get(p) ?? p;
                changedSet.add(path);
                // A path the patch removed (a deletion, or a rename's old name) is a deleted file.
                if (Fs.existsSync(Path.join(base.rootDir, path)) && !Fs.existsSync(Path.join(revDir, path))) {
                  deletedSet.add(path);
                }
              }
            }

            if (opts.files) {
              for (const [rawPath, content] of Object.entries(opts.files)) {
                const safe = yield* safeRelativePath(rawPath);
                if (Buffer.byteLength(content, "utf-8") > cfg.maxInlineFileBytes) {
                  return yield* new InvalidInputError({
                    message: `File ${safe} exceeds maxInlineFileBytes (${cfg.maxInlineFileBytes})`,
                  });
                }
                const abs = Path.join(revDir, safe);
                const landed = yield* own(revDir, safe);
                Fs.mkdirSync(Path.dirname(abs), { recursive: true });
                // Break hardlink before overwriting so immutable parent revision stays untouched!
                Fs.rmSync(abs, { force: true });
                Fs.writeFileSync(abs, content, "utf-8");
                deletedSet.delete(landed);
                changedSet.add(landed);
              }
            }

            if (opts.deletePaths) {
              for (const rawPath of opts.deletePaths) {
                const safe = yield* safeRelativePath(rawPath);
                const abs = Path.join(revDir, safe);
                const landed = yield* own(revDir, safe);
                if (Fs.existsSync(abs)) {
                  Fs.rmSync(abs, { force: true });
                  deletedSet.add(landed);
                  changedSet.add(landed);
                }
              }
            }

            const changedFiles = Array.from(changedSet).sort();
            const deletedFiles = Array.from(deletedSet).sort();
            const { hash: snapshotHash } = computeSnapshotHash(revDir);
            const detected = yield* detector.detect(
              revDir,
              opts.runnerOverride ?? (base.detected.chosen ? base.detected.kind : undefined),
            );
            const now = new Date().toISOString();

            db.query(
              `INSERT INTO revisions (id, workspace_id, parent_revision_id, root_dir, snapshot_hash, changed_files_json, detected_json, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
            ).run(
              revisionId,
              opts.workspaceId,
              base.revisionId,
              revDir,
              snapshotHash,
              JSON.stringify(changedFiles),
              JSON.stringify(detected),
              now,
            );

            db.query(
              `UPDATE workspaces SET latest_revision_id = ?1, updated_at = ?2 WHERE id = ?3`,
            ).run(revisionId, now, opts.workspaceId);

            return {
              revision: {
                workspaceId: opts.workspaceId,
                revisionId,
                parentRevisionId: base.revisionId,
                rootDir: revDir,
                snapshotHash,
                changedFiles,
                detected,
                createdAt: now,
              },
              parentRevisionId: base.revisionId,
              changedFiles,
              deletedFiles,
            };
          }).pipe(
            Effect.onError(() =>
              Effect.sync(() => Fs.rmSync(revDir, { recursive: true, force: true })),
            ),
          );
        }),

      getRevision: (workspaceId, revisionId) =>
        Effect.gen(function* () {
          const ws = db
            .query("SELECT * FROM workspaces WHERE id = ?1")
            .get(workspaceId) as WorkspaceRow | null;
          if (!ws) {
            return yield* new WorkspaceNotFound({ workspaceId });
          }
          const targetRevId = revisionId ?? ws.latest_revision_id;
          const row = db
            .query("SELECT * FROM revisions WHERE id = ?1 AND workspace_id = ?2")
            .get(targetRevId, workspaceId) as RevisionRow | null;
          if (!row) {
            return yield* new RevisionNotFound({
              workspaceId,
              revisionId: targetRevId,
            });
          }
          return rowToRevision(row);
        }),

      repoIdOf: (workspaceId) =>
        Effect.gen(function* () {
          const ws = db
            .query("SELECT name, repo_id FROM workspaces WHERE id = ?1")
            .get(workspaceId) as Pick<WorkspaceRow, "name" | "repo_id"> | null;
          if (!ws) return yield* new WorkspaceNotFound({ workspaceId });
          return ws.repo_id ?? ws.name;
        }),

      changesSinceGreen: (revision, runner) =>
        Effect.sync(() => {
          const changed = new Set<string>();
          const isGreen = db.query("SELECT 1 FROM green_runs WHERE revision_id = ?1 AND runner = ?2");
          const load = db.query("SELECT * FROM revisions WHERE id = ?1 AND workspace_id = ?2");
          let current = revision;
          while (!isGreen.get(current.revisionId, runner)) {
            for (const file of current.changedFiles) changed.add(file);
            const parent = current.parentRevisionId
              ? (load.get(current.parentRevisionId, current.workspaceId) as RevisionRow | null)
              : null;
            if (!parent) return null;
            current = rowToRevision(parent);
          }
          return [...changed].sort();
        }),

      beforeRevision: (revision, runner) =>
        Effect.sync(() => {
          const isGreen = db.query("SELECT 1 FROM green_runs WHERE revision_id = ?1 AND runner = ?2");
          const load = db.query("SELECT * FROM revisions WHERE id = ?1 AND workspace_id = ?2");
          const parentOf = (r: RevisionRecord) =>
            r.parentRevisionId ? (load.get(r.parentRevisionId, r.workspaceId) as RevisionRow | null) : null;
          const delta = new Set(revision.changedFiles);
          let row = parentOf(revision);
          if (!row) return null;
          let current = rowToRevision(row);
          while (!isGreen.get(current.revisionId, runner)) {
            row = parentOf(current);
            if (!row) break;
            for (const file of current.changedFiles) delta.add(file);
            current = rowToRevision(row);
          }
          return { before: current, delta: [...delta].sort() };
        }),

      forkOverlay: ({ before, after, paths, key }) =>
        Effect.gen(function* () {
          const known = db
            .query(
              `SELECT r.* FROM overlays o JOIN revisions r ON r.id = o.overlay_revision_id
               WHERE o.after_revision_id = ?1 AND o.before_revision_id = ?2 AND o.overlay_key = ?3`,
            )
            .get(after.revisionId, before.revisionId, key) as RevisionRow | null;
          if (known && Fs.existsSync(known.root_dir)) return rowToRevision(known);

          const revisionId = `rev_${Crypto.randomBytes(6).toString("hex")}`;
          const revDir = Path.join(workspacesRoot, before.workspaceId, revisionId);
          const changedFiles = [...paths].sort();
          const snapshotHash = yield* Effect.try({
            try: () => {
              cloneDirFast(before.rootDir, revDir);
              for (const rel of changedFiles) {
                const landed = ownPath(revDir, rel);
                const dst = Path.join(revDir, landed);
                const src = Path.join(after.rootDir, rel);
                // Break the hardlink first, so before stays untouched.
                Fs.rmSync(dst, { force: true });
                if (Fs.statSync(src, { throwIfNoEntry: false })?.isFile()) {
                  Fs.mkdirSync(Path.dirname(dst), { recursive: true });
                  Fs.copyFileSync(src, dst, Fs.constants.COPYFILE_FICLONE);
                }
              }
              return computeSnapshotHash(revDir).hash;
            },
            catch: (e) => {
              Fs.rmSync(revDir, { recursive: true, force: true });
              return new SnapshotStoreError({
                operation: "forkOverlay",
                message: e instanceof Error ? e.message : String(e),
              });
            },
          });
          const detected = yield* detector.detect(revDir, after.detected.chosen ? after.detected.kind : undefined);
          const now = new Date().toISOString();
          db.transaction(() => {
            if (known) db.query("DELETE FROM overlays WHERE overlay_revision_id = ?1").run(known.id);
            db.query(
              `INSERT INTO revisions (id, workspace_id, parent_revision_id, root_dir, snapshot_hash, changed_files_json, detected_json, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
            ).run(
              revisionId,
              before.workspaceId,
              before.revisionId,
              revDir,
              snapshotHash,
              JSON.stringify(changedFiles),
              JSON.stringify(detected),
              now,
            );
            db.query(
              `INSERT INTO overlays (overlay_revision_id, workspace_id, before_revision_id, after_revision_id, overlay_key)
               VALUES (?1, ?2, ?3, ?4, ?5)`,
            ).run(revisionId, before.workspaceId, before.revisionId, after.revisionId, key);
          })();
          return {
            workspaceId: before.workspaceId,
            revisionId,
            parentRevisionId: before.revisionId,
            rootDir: revDir,
            snapshotHash,
            changedFiles,
            detected,
            createdAt: now,
          };
        }),

      getFailBeforeMemo: (key) =>
        Effect.sync(() => {
          const row = db.query("SELECT result_json FROM fail_before_memo WHERE memo_key = ?1").get(key) as {
            result_json: string;
          } | null;
          return row ? (JSON.parse(row.result_json) as unknown) : null;
        }),

      putFailBeforeMemo: (key, workspaceId, value) =>
        Effect.sync(() => {
          db.query(
            `INSERT OR REPLACE INTO fail_before_memo (memo_key, workspace_id, result_json, created_at)
             VALUES (?1, ?2, ?3, ?4)`,
          ).run(key, workspaceId, JSON.stringify(value), new Date().toISOString());
        }),

      markGreen: (revision, runner) =>
        Effect.sync(() => {
          db.query(
            "INSERT OR IGNORE INTO green_runs (revision_id, workspace_id, runner) VALUES (?1, ?2, ?3)",
          ).run(revision.revisionId, revision.workspaceId, runner);
        }),

      unmarkGreen: (revision, runner) =>
        Effect.sync(() => {
          db.query("DELETE FROM green_runs WHERE revision_id = ?1 AND runner = ?2").run(revision.revisionId, runner);
        }),

      isGreen: (revisionId, runner) =>
        Effect.sync(
          () =>
            db.query("SELECT 1 FROM green_runs WHERE revision_id = ?1 AND runner = ?2").get(revisionId, runner) !==
            null,
        ),

      escapedSinceGreen: (revision, runner) =>
        Effect.sync(() => {
          const escaped = new Set<string>();
          const isGreen = db.query("SELECT 1 FROM green_runs WHERE revision_id = ?1 AND runner = ?2");
          const runs = db.query(
            "SELECT escaped_json FROM runs WHERE revision_id = ?1 AND runner = ?2 AND escaped_json IS NOT NULL",
          );
          const load = db.query("SELECT * FROM revisions WHERE id = ?1 AND workspace_id = ?2");
          let current: RevisionRecord | null = revision;
          while (current && !isGreen.get(current.revisionId, runner)) {
            for (const row of runs.all(current.revisionId, runner) as Array<{ escaped_json: string }>) {
              for (const file of JSON.parse(row.escaped_json) as Array<string>) escaped.add(file);
            }
            const parent: RevisionRow | null = current.parentRevisionId
              ? (load.get(current.parentRevisionId, current.workspaceId) as RevisionRow | null)
              : null;
            current = parent ? rowToRevision(parent) : null;
          }
          return [...escaped].sort();
        }),

      flakyFiles: (repoId, runner, files) =>
        Effect.sync(() => {
          const known = db.query("SELECT 1 FROM flaky_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3");
          return new Set(files.filter((f) => known.get(repoId, runner, f) !== null));
        }),

      recordFlip: (repoId, runner, files, opts) =>
        Effect.sync(() => {
          const at = new Date().toISOString();
          const snapshotHash = opts?.snapshotHash ?? "";
          const runId = opts?.runId ?? "";
          const cutoff = new Date(Date.now() - cfg.quarantineFlipWindowDays * 86_400_000).toISOString();
          const flip = db.query(
            `INSERT INTO flaky_files (repo_id, runner, file, flips, last_flip_at) VALUES (?1, ?2, ?3, 1, ?4)
             ON CONFLICT (repo_id, runner, file) DO UPDATE SET flips = flips + 1, last_flip_at = ?4`,
          );
          const logFlip = db.query(
            `INSERT INTO flake_flips (repo_id, runner, file, snapshot_hash, run_id, flipped_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          );
          const windowFlips = db.query(
            `SELECT run_id FROM flake_flips
             WHERE repo_id = ?1 AND runner = ?2 AND file = ?3 AND flipped_at >= ?4`,
          );
          const existingQ = db.query(
            `SELECT * FROM quarantined_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`,
          );
          const upsertProposal = db.query(
            `INSERT INTO quarantined_files (
               repo_id, runner, file, status, reason, evidence_run_ids_json,
               proposed_at, quarantined_at, expires_at, consecutive_passes, pass_hashes_json, updated_at
             ) VALUES (?1, ?2, ?3, 'proposed', ?4, ?5, ?6, NULL, NULL, 0, '[]', ?6)
             ON CONFLICT (repo_id, runner, file) DO UPDATE SET
               status = 'proposed',
               reason = ?4,
               evidence_run_ids_json = ?5,
               proposed_at = COALESCE(quarantined_files.proposed_at, ?6),
               quarantined_at = NULL,
               expires_at = NULL,
               updated_at = ?6`,
          );
          const updateEvidence = db.query(
            `UPDATE quarantined_files SET evidence_run_ids_json = ?4, updated_at = ?5
             WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`,
          );
          db.transaction(() => {
            for (const file of files) {
              flip.run(repoId, runner, file, at);
              logFlip.run(repoId, runner, file, snapshotHash, runId, at);
              const recent = windowFlips.all(repoId, runner, file, cutoff) as Array<{ run_id: string }>;
              if (recent.length >= cfg.quarantineFlipThreshold) {
                const evidence = [...new Set(recent.map((r) => r.run_id).filter(Boolean))];
                const cur = existingQ.get(repoId, runner, file) as QuarantineRow | null;
                const activeQuarantine =
                  cur !== null &&
                  cur.status === "quarantined" &&
                  (cur.expires_at === null || cur.expires_at > at);
                if (activeQuarantine) {
                  const merged = [...new Set([...(JSON.parse(cur.evidence_run_ids_json) as Array<string>), ...evidence])];
                  updateEvidence.run(repoId, runner, file, JSON.stringify(merged), at);
                } else {
                  const reason = `Auto-proposed: flipped ${recent.length} times within ${cfg.quarantineFlipWindowDays}d on the same snapshot hash`;
                  upsertProposal.run(repoId, runner, file, reason, JSON.stringify(evidence), at);
                }
              }
            }
          })();
        }),

      recordFileOutcome: ({ repoId, runner, files, snapshotHash, runId, outcome }) =>
        Effect.gen(function* () {
          const at = new Date().toISOString();
          const flipped: Array<string> = [];
          const find = db.query(
            `SELECT last_outcome, last_run_id FROM file_hash_outcomes
             WHERE repo_id = ?1 AND runner = ?2 AND file = ?3 AND snapshot_hash = ?4`,
          );
          const upsert = db.query(
            `INSERT INTO file_hash_outcomes (repo_id, runner, file, snapshot_hash, last_outcome, last_run_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (repo_id, runner, file, snapshot_hash) DO UPDATE SET
               last_outcome = ?5, last_run_id = ?6, updated_at = ?7`,
          );
          db.transaction(() => {
            for (const file of files) {
              const prev = find.get(repoId, runner, file, snapshotHash) as {
                last_outcome: string;
                last_run_id: string;
              } | null;
              if (prev && prev.last_outcome !== outcome) {
                flipped.push(file);
              }
              upsert.run(repoId, runner, file, snapshotHash, outcome, runId, at);
            }
          })();
          if (flipped.length > 0) {
            yield* service.recordFlip(repoId, runner, flipped, { snapshotHash, runId });
          }
        }),

      recordQuarantinedOutcome: ({ repoId, runner, file, snapshotHash, passed }) =>
        Effect.sync(() => {
          const at = new Date().toISOString();
          const row = db
            .query(`SELECT * FROM quarantined_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3 AND status = 'quarantined'`)
            .get(repoId, runner, file) as QuarantineRow | null;
          if (!row || (row.expires_at !== null && row.expires_at <= at)) return;
          if (!passed) {
            db.query(
              `UPDATE quarantined_files SET consecutive_passes = 0, pass_hashes_json = '[]', updated_at = ?4
               WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`,
            ).run(repoId, runner, file, at);
            return;
          }
          const passes = row.consecutive_passes + 1;
          const hashes = new Set(JSON.parse(row.pass_hashes_json) as Array<string>);
          hashes.add(snapshotHash);
          if (passes >= cfg.quarantineExitPasses && hashes.size >= cfg.quarantineExitHashes) {
            db.query(`DELETE FROM quarantined_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`).run(
              repoId,
              runner,
              file,
            );
          } else {
            db.query(
              `UPDATE quarantined_files SET consecutive_passes = ?4, pass_hashes_json = ?5, updated_at = ?6
               WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`,
            ).run(repoId, runner, file, passes, JSON.stringify([...hashes]), at);
          }
        }),

      activeQuarantinedFiles: (repoId, runner) =>
        Effect.sync(() => {
          const now = new Date().toISOString();
          const rows = db
            .query(
              `SELECT * FROM quarantined_files
               WHERE repo_id = ?1 AND runner = ?2 AND status = 'quarantined'
                 AND (expires_at IS NULL OR expires_at > ?3)`,
            )
            .all(repoId, runner, now) as Array<QuarantineRow>;
          return new Map(rows.map((r) => [r.file, rowToQuarantineEntry(r)]));
        }),

      quarantineFile: ({ repoId, runner, file, reason }) =>
        Effect.gen(function* () {
          const trimmedRepo = repoId.trim();
          const trimmedReason = reason.trim();
          if (!trimmedRepo) {
            return yield* new InvalidInputError({ message: "quarantine requires a non-empty `repoId`" });
          }
          if (!trimmedReason) {
            return yield* new InvalidInputError({ message: "quarantine requires a non-empty `reason`" });
          }
          const safe = yield* safeRelativePath(file);
          const now = new Date().toISOString();
          const expiresAt = new Date(Date.now() + cfg.quarantineTtlDays * 86_400_000).toISOString();
          const existing = db
            .query(`SELECT * FROM quarantined_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`)
            .get(trimmedRepo, runner, safe) as QuarantineRow | null;
          const evidenceJson = existing?.evidence_run_ids_json ?? "[]";
          const proposedAt = existing?.proposed_at ?? null;
          db.query(
            `INSERT INTO quarantined_files (
               repo_id, runner, file, status, reason, evidence_run_ids_json,
               proposed_at, quarantined_at, expires_at, consecutive_passes, pass_hashes_json, updated_at
             ) VALUES (?1, ?2, ?3, 'quarantined', ?4, ?5, ?6, ?7, ?8, 0, '[]', ?7)
             ON CONFLICT (repo_id, runner, file) DO UPDATE SET
               status = 'quarantined',
               reason = ?4,
               quarantined_at = ?7,
               expires_at = ?8,
               consecutive_passes = 0,
               pass_hashes_json = '[]',
               updated_at = ?7`,
          ).run(trimmedRepo, runner, safe, trimmedReason, evidenceJson, proposedAt, now, expiresAt);
          const saved = db
            .query(`SELECT * FROM quarantined_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`)
            .get(trimmedRepo, runner, safe) as QuarantineRow;
          return rowToQuarantineEntry(saved);
        }),

      unquarantineFile: ({ repoId, runner, file, reason }) =>
        Effect.gen(function* () {
          const trimmedRepo = repoId.trim();
          const trimmedReason = reason.trim();
          if (!trimmedRepo) {
            return yield* new InvalidInputError({ message: "unquarantine requires a non-empty `repoId`" });
          }
          if (!trimmedReason) {
            return yield* new InvalidInputError({ message: "unquarantine requires a non-empty `reason`" });
          }
          const safe = yield* safeRelativePath(file);
          const res = db
            .query(`DELETE FROM quarantined_files WHERE repo_id = ?1 AND runner = ?2 AND file = ?3`)
            .run(trimmedRepo, runner, safe);
          return {
            unquarantined: res.changes > 0,
            repoId: trimmedRepo,
            runner,
            file: safe,
            reason: trimmedReason,
          };
        }),

      listQuarantined: (opts) =>
        Effect.sync(() => {
          const now = new Date().toISOString();
          const clauses: Array<string> = [
            "(status = 'proposed' OR expires_at IS NULL OR expires_at > ?1)",
          ];
          const params: Array<string> = [now];
          if (opts?.repoId) {
            clauses.push(`repo_id = ?${params.length + 1}`);
            params.push(opts.repoId);
          }
          if (opts?.runner) {
            clauses.push(`runner = ?${params.length + 1}`);
            params.push(opts.runner);
          }
          if (opts?.status) {
            clauses.push(`status = ?${params.length + 1}`);
            params.push(opts.status);
          }
          const rows = db
            .query(`SELECT * FROM quarantined_files WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC`)
            .all(...params) as Array<QuarantineRow>;
          return rows.map(rowToQuarantineEntry);
        }),

      recordRun: (run) =>
        Effect.sync(() => {
          db.query(
            `INSERT INTO runs (run_id, runner, workspace_id, revision_id, snapshot_hash, mode, isolation,
               filtered, ok, coverage, reason, selected_json, total_tests, passed, failed, skipped,
               started_at, finished_at, escaped_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)`,
          ).run(
            run.runId,
            run.runner,
            run.workspaceId,
            run.revisionId,
            run.snapshotHash,
            run.mode,
            run.isolation,
            run.filtered ? 1 : 0,
            run.ok ? 1 : 0,
            run.coverage,
            run.reason,
            JSON.stringify(run.selected),
            run.totalTests,
            run.passed,
            run.failed,
            run.skipped,
            run.startedAt,
            run.finishedAt,
            run.escaped.length > 0 ? JSON.stringify(run.escaped) : null,
          );
        }),

      lastGreenAffectedRun: (revisionId, runner) =>
        Effect.sync(() => {
          const row = db
            .query(
              `SELECT run_id, selected_json FROM runs
               WHERE revision_id = ?1 AND runner = ?2 AND mode = 'affected' AND ok = 1 AND filtered = 0
               ORDER BY finished_at DESC LIMIT 1`,
            )
            .get(revisionId, runner) as { run_id: string; selected_json: string } | null;
          return row ? { runId: row.run_id, selected: JSON.parse(row.selected_json) as Array<string> } : null;
        }),

      revisionChain: (revision) =>
        Effect.sync(() => {
          const load = db.query("SELECT * FROM revisions WHERE id = ?1 AND workspace_id = ?2");
          const chain = [revision];
          let current = revision;
          while (current.parentRevisionId) {
            const parent = load.get(current.parentRevisionId, current.workspaceId) as RevisionRow | null;
            if (!parent) break;
            current = rowToRevision(parent);
            chain.push(current);
          }
          return chain;
        }),

      runsOf: (revisionId) =>
        Effect.sync(() =>
          (
            db
              .query("SELECT * FROM runs WHERE revision_id = ?1 ORDER BY finished_at DESC, rowid DESC")
              .all(revisionId) as Array<RunRow>
          ).map(rowToRun),
        ),

      getWorkspaceSummary: (workspaceId) =>
        Effect.gen(function* () {
          const ws = db
            .query("SELECT * FROM workspaces WHERE id = ?1")
            .get(workspaceId) as WorkspaceRow | null;
          if (!ws) {
            return yield* new WorkspaceNotFound({ workspaceId });
          }
          const rev = db
            .query("SELECT * FROM revisions WHERE id = ?1")
            .get(ws.latest_revision_id) as RevisionRow | null;
          if (!rev) {
            return yield* new WorkspaceNotFound({ workspaceId });
          }
          const countRow = db
            .query(REVISION_COUNT)
            .get(workspaceId) as { n: number };

          return {
            workspaceId: ws.id,
            name: ws.name,
            latestRevisionId: ws.latest_revision_id,
            revisionCount: countRow.n,
            snapshotHash: rev.snapshot_hash,
            detected: JSON.parse(rev.detected_json) as DetectedRunner,
            createdAt: ws.created_at,
            updatedAt: ws.updated_at,
          };
        }),

      listWorkspaces: () =>
        Effect.sync(() => {
          const rows = db
            .query("SELECT * FROM workspaces ORDER BY updated_at DESC LIMIT 200")
            .all() as Array<WorkspaceRow>;
          const out: Array<WorkspaceSummary> = [];
          for (const ws of rows) {
            const rev = db
              .query("SELECT * FROM revisions WHERE id = ?1")
              .get(ws.latest_revision_id) as RevisionRow | null;
            if (!rev) continue;
            const countRow = db
              .query(REVISION_COUNT)
              .get(ws.id) as { n: number };
            out.push({
              workspaceId: ws.id,
              name: ws.name,
              latestRevisionId: ws.latest_revision_id,
              revisionCount: countRow.n,
              snapshotHash: rev.snapshot_hash,
              detected: JSON.parse(rev.detected_json) as DetectedRunner,
              createdAt: ws.created_at,
              updatedAt: ws.updated_at,
            });
          }
          return out;
        }),

      deleteWorkspace: (workspaceId) =>
        Effect.gen(function* () {
          const ws = db
            .query("SELECT id FROM workspaces WHERE id = ?1")
            .get(workspaceId) as { id: string } | null;
          if (!ws) {
            return yield* new WorkspaceNotFound({ workspaceId });
          }
          db.query("DELETE FROM green_runs WHERE workspace_id = ?1").run(workspaceId);
          db.query("DELETE FROM runs WHERE workspace_id = ?1").run(workspaceId);
          db.query("DELETE FROM overlays WHERE workspace_id = ?1").run(workspaceId);
          db.query("DELETE FROM fail_before_memo WHERE workspace_id = ?1").run(workspaceId);
          db.query("DELETE FROM revisions WHERE workspace_id = ?1").run(workspaceId);
          db.query("DELETE FROM workspaces WHERE id = ?1").run(workspaceId);
          Fs.rmSync(Path.join(workspacesRoot, workspaceId), {
            recursive: true,
            force: true,
          });
          return { deleted: true, workspaceId };
        }),

      countWorkspaces: () =>
        Effect.sync(() => {
          const row = db
            .query("SELECT COUNT(*) AS n FROM workspaces")
            .get() as { n: number };
          return row.n;
        }),
    };

    return service;
  }),
);
