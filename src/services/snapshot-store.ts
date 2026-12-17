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
import type { DetectedRunner, RunnerKind, WorkspaceSummary } from "../schema.ts";
import { RunnerDetector } from "./detector.ts";
import { computeSnapshotHash } from "./fingerprint.ts";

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

export interface SnapshotStoreService {
  readonly createWorkspace: (opts: {
    readonly name?: string;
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

  /**
   * Every file changed since the closest ancestor (or this revision itself) where
   * all tests passed, or null when no ancestor ever passed.
   */
  readonly changesSinceGreen: (
    revision: RevisionRecord,
  ) => Effect.Effect<ReadonlyArray<string> | null>;

  /** Records that every test of this revision is known to pass. */
  readonly markGreen: (revision: RevisionRecord) => Effect.Effect<void>;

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
const SYMLINK_HEAVY_DIRS = new Set(["node_modules", ".venv", "venv", "target", "build"]);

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
  allowSymlinks = true,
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
  const isProjectLink = (link: string): boolean => {
    const inside = targetInside(srcRoot, link);
    return inside !== null && !inside.split(Path.sep).some((part) => SYMLINK_HEAVY_DIRS.has(part));
  };
  /** Folders in `node_modules` that hold more packages or commands, not one package. */
  const isGroup = (entry: Fs.Dirent) =>
    entry.isDirectory() && (entry.name.startsWith("@") || entry.name === ".bin");
  const hasProjectLinks = (dir: string): boolean =>
    Fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
      const path = Path.join(dir, entry.name);
      return entry.isSymbolicLink() ? isProjectLink(path) : isGroup(entry) && hasProjectLinks(path);
    });

  /** Links a heavy folder as a whole, or entry by entry when some lead back into the project. */
  const linkHeavy = (srcDir: string, dstDir: string) => {
    if (!hasProjectLinks(srcDir)) {
      Fs.symlinkSync(Path.resolve(srcDir), dstDir);
      return;
    }
    Fs.mkdirSync(dstDir);
    for (const entry of Fs.readdirSync(srcDir, { withFileTypes: true })) {
      const src = Path.join(srcDir, entry.name);
      const dst = Path.join(dstDir, entry.name);
      if (entry.isSymbolicLink()) cloneLink(src, dst);
      else if (isGroup(entry)) linkHeavy(src, dst);
      else if (entry.isDirectory()) Fs.symlinkSync(Path.resolve(src), dst);
      else if (entry.isFile()) Fs.copyFileSync(src, dst, Fs.constants.COPYFILE_FICLONE);
    }
  };

  const clone = (srcDir: string, dstDir: string) => {
    Fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of Fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_COPY_ENTRIES.has(entry.name)) continue;
      const src = Path.join(srcDir, entry.name);
      const dst = Path.join(dstDir, entry.name);
      if (entry.isSymbolicLink()) {
        if (allowSymlinks) cloneLink(src, dst);
      } else if (entry.isDirectory()) {
        if (allowSymlinks && SYMLINK_HEAVY_DIRS.has(entry.name)) linkHeavy(src, dst);
        else clone(src, dst);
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
  clone(srcRoot, dstRoot);
};

/**
 * Makes sure a change to `rel` stays inside `rootDir`. Heavy folders such as `build` are links
 * to an earlier revision or to the user's own folder, so writing through one would change
 * files that are not ours. Each such folder on the way becomes a real one: its files are
 * copied and its subfolders linked. Links within the project are simply followed.
 */
const ownPath = (rootDir: string, rel: string): void => {
  const root = Fs.realpathSync(rootDir);
  let dir = root;
  for (const part of rel.split("/").slice(0, -1)) {
    dir = Path.join(dir, part);
    const stat = Fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isSymbolicLink()) continue;
    const target = Fs.realpathSync(dir);
    if (!Fs.statSync(target).isDirectory()) return;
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
};

/** Removes every symlink, so later reads and writes cannot leave the workspace. */
const removeSymlinks = (dir: string): void => {
  for (const entry of Fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = Path.join(dir, entry.name);
    if (entry.isSymbolicLink()) Fs.unlinkSync(abs);
    else if (entry.isDirectory()) removeSymlinks(abs);
  }
};

const HOSTED_GIT_URL =
  /^https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?$/;
const HOSTED_GIT_REF = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/;
const HOSTED_MAX_WORKSPACES = 100;
const HOSTED_CLONE_TIMEOUT_MS = 2 * 60 * 1000;

/** Keeps the server's own git config, credentials and other protocols away from customer repos. */
const gitEnv = (hosted: boolean): Record<string, string | undefined> =>
  hosted
    ? {
        PATH: process.env.PATH,
        HOME: "/nonexistent",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "https",
        GIT_TERMINAL_PROMPT: "0",
        GIT_LFS_SKIP_SMUDGE: "1",
      }
    : process.env;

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
  env: Record<string, string | undefined> = process.env,
): { exitCode: number; stdout: string; stderr: string } => {
  const proc = Bun.spawnSync([...cmd], {
    env,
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

    CREATE TABLE IF NOT EXISTS green_revisions (
      revision_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shard_cache (
      cache_key TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
};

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

          if (cfg.tenant) {
            const reject =
              opts.sourceDir !== undefined
                ? "`sourceDir` only works when you self-host testfaf; use `files` or `gitUrl`"
                : opts.gitUrl !== undefined && !HOSTED_GIT_URL.test(opts.gitUrl)
                  ? "`gitUrl` must be a public https repo on github.com, gitlab.com, bitbucket.org or codeberg.org"
                  : opts.ref !== undefined && !HOSTED_GIT_REF.test(opts.ref)
                    ? "`ref` is not a valid branch or tag name"
                    : (yield* service.countWorkspaces()) >= HOSTED_MAX_WORKSPACES
                      ? `Workspace limit reached (${HOSTED_MAX_WORKSPACES}); delete old workspaces first`
                      : null;
            if (reject) return yield* new InvalidInputError({ message: reject });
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
              try: () => cloneDirFast(absSrc, revDir, true, true),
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
              ...(cfg.tenant ? ["-c", "http.followRedirects=false"] : []),
              "--",
              opts.gitUrl,
              revDir,
            ];
            // Async: a slow clone must not freeze every other customer's requests.
            const res = yield* Effect.promise(async () => {
              const proc = Bun.spawn(cloneArgs, {
                env: gitEnv(Boolean(cfg.tenant)),
                stdout: "ignore",
                stderr: "pipe",
                ...(cfg.tenant ? { timeout: HOSTED_CLONE_TIMEOUT_MS, killSignal: "SIGKILL" } : {}),
              });
              const stderr = await new Response(proc.stderr).text();
              return { exitCode: await proc.exited, stderr };
            });
            if (res.exitCode !== 0) {
              Fs.rmSync(Path.dirname(revDir), { recursive: true, force: true });
              return yield* new SnapshotStoreError({
                operation: "git clone",
                message: res.stderr.trim() || `git clone failed (${res.exitCode})`,
              });
            }
            Fs.rmSync(Path.join(revDir, ".git"), { recursive: true, force: true });
            if (cfg.tenant) removeSymlinks(revDir);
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

          db.query(
            `INSERT INTO workspaces (id, name, latest_revision_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)`,
          ).run(workspaceId, name, revisionId, now);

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
            try: () => cloneDirFast(base.rootDir, revDir, !cfg.tenant),
            catch: (e) =>
              new SnapshotStoreError({
                operation: "forkRevision",
                message: e instanceof Error ? e.message : String(e),
              }),
          });

          const changedSet = new Set<string>();
          const deletedFiles: Array<string> = [];

          if (opts.patch) {
            for (const p of pathsInPatch(opts.patch)) {
              ownPath(revDir, yield* safeRelativePath(p));
            }
            const patchRes = runCmdSync(
              ["git", "apply", "--whitespace=nowarn", "-"],
              revDir,
              opts.patch,
              gitEnv(Boolean(cfg.tenant)),
            );
            if (cfg.tenant) removeSymlinks(revDir);
            if (patchRes.exitCode !== 0) {
              Fs.rmSync(revDir, { recursive: true, force: true });
              return yield* new PatchApplyError({
                message: "Failed to apply unified diff patch",
                stderr: patchRes.stderr.trim(),
              });
            }
            for (const p of pathsInPatch(opts.patch)) changedSet.add(p);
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
              ownPath(revDir, safe);
              Fs.mkdirSync(Path.dirname(abs), { recursive: true });
              // Break hardlink before overwriting so immutable parent revision stays untouched!
              Fs.rmSync(abs, { force: true });
              Fs.writeFileSync(abs, content, "utf-8");
              changedSet.add(safe);
            }
          }

          if (opts.deletePaths) {
            for (const rawPath of opts.deletePaths) {
              const safe = yield* safeRelativePath(rawPath);
              const abs = Path.join(revDir, safe);
              ownPath(revDir, safe);
              if (Fs.existsSync(abs)) {
                Fs.rmSync(abs, { force: true });
                deletedFiles.push(safe);
                changedSet.add(safe);
              }
            }
          }

          const changedFiles = Array.from(changedSet).sort();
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

      changesSinceGreen: (revision) =>
        Effect.sync(() => {
          const changed = new Set<string>();
          const isGreen = db.query("SELECT 1 FROM green_revisions WHERE revision_id = ?1");
          const load = db.query("SELECT * FROM revisions WHERE id = ?1 AND workspace_id = ?2");
          let current = revision;
          while (!isGreen.get(current.revisionId)) {
            for (const file of current.changedFiles) changed.add(file);
            const parent = current.parentRevisionId
              ? (load.get(current.parentRevisionId, current.workspaceId) as RevisionRow | null)
              : null;
            if (!parent) return null;
            current = rowToRevision(parent);
          }
          return [...changed].sort();
        }),

      markGreen: (revision) =>
        Effect.sync(() => {
          db.query(
            "INSERT OR IGNORE INTO green_revisions (revision_id, workspace_id) VALUES (?1, ?2)",
          ).run(revision.revisionId, revision.workspaceId);
        }),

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
            .query("SELECT COUNT(*) AS n FROM revisions WHERE workspace_id = ?1")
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
              .query("SELECT COUNT(*) AS n FROM revisions WHERE workspace_id = ?1")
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
          db.query("DELETE FROM green_revisions WHERE workspace_id = ?1").run(workspaceId);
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
