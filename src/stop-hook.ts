/**
 * `testfaf stop-hook`: the Claude Code hook that `.claude-plugin/plugin.json` installs. When
 * Claude is about to stop, it tests the working tree on the user's testfaf server and blocks
 * once if the result is red. Hook contract: https://code.claude.com/docs/en/hooks
 *
 * It fails open: with no server, no change, or a check that cannot finish, Claude stops as usual.
 */
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { DEFAULT_TESTFAF_URL } from "./ci.ts";
import type { RunTestResponse, SendCodeDiffResponse, UploadTestResponse } from "./schema.ts";

export interface HookInput {
  readonly hook_event_name?: string;
  readonly session_id?: string;
  readonly cwd?: string;
  /** True when a Stop hook already sent Claude back to work in this turn. */
  readonly stop_hook_active?: boolean;
}

export interface HookOutput {
  readonly decision?: "block";
  readonly reason?: string;
  /** Shown to the user; Claude still stops. */
  readonly systemMessage?: string;
}

/** The last checked snapshot of a checkout, and the server revision that holds it. */
interface LastCheck {
  readonly tree: string;
  /** `ignoredFingerprint` at the last full upload. A diff cannot carry changes to those files. */
  readonly ignored: string;
  /** `none`: the check ended without a result, e.g. a timeout. */
  readonly verdict: "green" | "red" | "none";
  readonly summary: string;
  /** Absent when the server holds no usable copy. */
  readonly workspaceId?: string;
  readonly revisionId?: string;
  /** The server cannot see this folder, so it has no git-ignored files. */
  readonly inline?: boolean;
}

/** Git's id of the empty tree. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Below the hook's 600 s timeout in plugin.json, so the user is told instead of cut off. */
const CHECK_TIMEOUT_MS = 570_000;
const HEALTH_TIMEOUT_MS = 3_000;

class ApiError extends Error {}

const git = (cwd: string, args: ReadonlyArray<string>, env: Record<string, string> = {}): Buffer => {
  // A split index would put a shared part in the user's .git.
  const res = Bun.spawnSync(["git", "-c", "core.splitIndex=false", ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr.toString().trim().slice(0, 300)}`);
  return res.stdout;
};

const gitLine = (cwd: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    return git(cwd, args).toString().trim();
  } catch {
    return undefined;
  }
};

/** Git settings that keep new objects out of the user's repository. */
const objectEnv = (root: string, objects: string): Record<string, string> => {
  Fs.mkdirSync(objects, { recursive: true });
  return {
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: Path.resolve(root, git(root, ["rev-parse", "--git-path", "objects"]).toString().trim()),
  };
};

/** The git tree id of every file that is not ignored, as it is on disk. The user's repository is only read. */
const snapshotTree = (root: string, objects: string): { readonly tree: string; readonly submodules: boolean } => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-index-"));
  try {
    const index = Path.join(dir, "index");
    const env = { ...objectEnv(root, objects), GIT_INDEX_FILE: index };
    const current = Path.resolve(root, git(root, ["rev-parse", "--git-path", "index"]).toString().trim());
    // Starting from the real index, git only reads the files that changed.
    if (Fs.existsSync(current)) {
      Fs.copyFileSync(current, index);
      // Git re-reads files as new as the index; a newer copy would hide an edit from that second.
      const written = Math.floor(Fs.statSync(current).mtimeMs / 1000);
      Fs.utimesSync(index, written, written);
      // `git add` skips files marked assume-unchanged (lower-case tags) or skip-worktree (S), even
      // when they did change. An absent S file is a sparse checkout's, and stays marked.
      const tagged = git(root, ["ls-files", "-v", "-z"], env).toString().split("\0");
      const unmark = (flag: string, tag: RegExp) => {
        const files = tagged.filter((l) => tag.test(l)).map((l) => l.slice(2));
        const present = files.filter((f) => Fs.lstatSync(Path.join(root, f), { throwIfNoEntry: false }));
        if (present.length > 0) git(root, ["update-index", flag, "--", ...present], env);
      };
      unmark("--no-assume-unchanged", /^[a-z] /);
      unmark("--no-skip-worktree", /^s /i);
    }
    git(root, ["add", "-A"], env);
    return {
      tree: git(root, ["write-tree"], env).toString().trim(),
      submodules: /(^|\0)160000 /.test(git(root, ["ls-files", "-s", "-z"], env).toString()),
    };
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** Folders the server links to instead of copying, so only what sits directly inside can be stale. */
const LINKED = new Set(["node_modules", ".venv", "venv", ".pixi", "target", "build"]);

/** Hash of the names, modes, sizes and times of the files git ignores: a diff leaves them out, but tests may read them. */
const ignoredFingerprint = (root: string): string => {
  const hash = Crypto.createHash("sha256");
  const visit = (rel: string, depth: number) => {
    const stat = Fs.lstatSync(Path.join(root, rel), { throwIfNoEntry: false });
    if (!stat) return;
    hash.update(`${rel}\0${stat.isDirectory() && depth !== 0 ? "" : `${stat.mode}:${stat.size}:${stat.mtimeMs}`}\0`);
    if (!stat.isDirectory() || depth === 0) return;
    const linked = LINKED.has(Path.basename(rel));
    for (const name of Fs.readdirSync(Path.join(root, rel)).sort()) {
      // Tools rewrite their caches in here on every run.
      if (linked && name.startsWith(".") && name !== ".bin") continue;
      visit(Path.join(rel, name), linked ? 0 : -1);
    }
  };
  const list = git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  for (const rel of list.toString().split("\0").filter(Boolean).sort()) visit(rel, -1);
  return hash.digest("hex");
};

/** The diff between two trees, or undefined when it would not give the server the bytes on disk. */
const diffTrees = (root: string, objects: string, from: string, to: string): string | undefined => {
  const env = objectEnv(root, objects);
  const diff = (...args: Array<string>) =>
    git(root, ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-ext-diff", ...args, from, to], env);
  try {
    // Line-ending settings and filters such as Git LFS store other bytes than the file has.
    const raw = diff("--raw", "--no-abbrev", "-z").toString().split("\0");
    const files = raw.flatMap((entry, i) => {
      const [, mode, , id] = entry.split(" ");
      return entry.startsWith(":") && mode?.startsWith("100") ? [{ id, path: raw[i + 1]! }] : [];
    });
    for (let i = 0; i < files.length; i += 500) {
      const part = files.slice(i, i + 500);
      const ids = git(root, ["hash-object", "--no-filters", "--", ...part.map((f) => f.path)]).toString().trim().split("\n");
      if (part.some((f, k) => f.id !== ids[k])) return undefined;
    }
    const patch = diff("--binary", "--full-index", "--no-color", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(patch);
  } catch {
    return undefined;
  }
};

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What ran, in words. Says so whenever it was less than the full suite. */
const describeScope = (run: RunTestResponse): string => {
  const partial = run.suites.some((s) => s.selection.coverage !== "full");
  if (!partial) return `The full suite ran (${plural(run.totalTestsInRepo, "test file")}).`;
  return `Only affected tests ran (${run.totalTestsSelected} of ${plural(run.totalTestsInRepo, "test file")}), not the full suite.`;
};

const describeFailure = (run: RunTestResponse): string => {
  const red = run.shards.filter((s) => !s.ok);
  if (run.failedTests && run.failedTests.length > 0) {
    const more = run.failedTests.length - 5;
    return `Failing: ${run.failedTests.slice(0, 5).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
  }
  const log = red.map((s) => s.stderr.trim() || s.stdout.trim()).find(Boolean);
  return [run.message, log ? `Output ends with:\n${log.slice(-600)}` : ""].filter(Boolean).join(" ");
};

const describe = (run: RunTestResponse): string => {
  const red = run.shards.filter((s) => !s.ok);
  const flaky = red.length > 0 && red.every((s) => s.flakeStatus === "flaky");
  const verdict = run.ok ? "green" : flaky ? "flaky (failed, then passed on a rerun)" : "red";
  return [
    `testfaf: the current code is ${verdict}, ${run.passed} passed, ${run.failed} failed.`,
    describeScope(run),
    ...(run.ok ? [] : [describeFailure(run)]),
  ].join(" ");
};

export const runStopHook = async (
  input: HookInput,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<HookOutput | undefined> => {
  const root = gitLine(input.cwd ?? process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;

  const baseUrl = (env.TESTFAF_URL || DEFAULT_TESTFAF_URL).replace(/\/+$/, "");
  const stateDir = env.CLAUDE_PLUGIN_DATA || Path.join(Os.homedir(), ".cache", "testfaf", "stop-hook");
  const stateFile = (kind: string, id: string) =>
    Path.join(stateDir, `${kind}-${Crypto.createHash("sha256").update(id).digest("hex").slice(0, 24)}`);
  const startFile = stateFile("start", `${input.session_id ?? ""}\0${root}`);
  const checkFile = stateFile("check", `${baseUrl}\0${root}`);
  const objects = stateFile("objects", root);
  const save = (file: string, text: string) => {
    Fs.mkdirSync(stateDir, { recursive: true });
    const tmp = `${file}.${process.pid}`;
    Fs.writeFileSync(tmp, text);
    Fs.renameSync(tmp, file);
  };
  const load = (file: string): string | undefined =>
    Fs.existsSync(file) ? Fs.readFileSync(file, "utf-8") : undefined;

  if (input.hook_event_name === "SessionStart") {
    // Also fires on resume and compact: the first snapshot of the session is the one to keep.
    if (!Fs.existsSync(startFile)) save(startFile, snapshotTree(root, objects).tree);
    return undefined;
  }

  const { tree, submodules } = snapshotTree(root, objects);
  const start = load(startFile) ?? gitLine(root, ["rev-parse", "HEAD^{tree}"]);
  if (tree === start) return undefined;

  const signal = AbortSignal.timeout(timeoutMs);
  const call = async <T>(method: string, path: string, body?: unknown, limit = signal): Promise<T> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      signal: limit,
      // Bun drops a silent request after 5 minutes unless told not to.
      timeout: false,
      headers: {
        "content-type": "application/json",
        ...(env.TESTFAF_API_TOKEN ? { authorization: `Bearer ${env.TESTFAF_API_TOKEN}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as RequestInit);
    const text = await res.text();
    if (!res.ok) throw new ApiError(`${path} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  };

  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    // Port 8787 is also another tool's default, so make sure it is testfaf before sending code.
    if (((await res.json()) as { service?: string } | null)?.service !== "testfaf") return undefined;
  } catch (err) {
    // Without a server no full upload comes by to empty this.
    Fs.rmSync(objects, { recursive: true, force: true });
    if ((err as Error).name !== "TimeoutError") return undefined;
    return { systemMessage: `testfaf: tests were not checked, ${baseUrl} did not answer in time.` };
  }

  const last = ((): LastCheck | undefined => {
    try {
      return JSON.parse(load(checkFile) ?? "null") ?? undefined;
    } catch {
      return undefined;
    }
  })();
  const ignored = ignoredFingerprint(root);
  if (last?.tree === tree) {
    if (last.verdict !== "red") return undefined;
    // Something git ignores, such as an install, may have fixed it. If not, this exact code
    // already sent Claude back once, so the user is told and Claude is not blocked again.
    if (last.ignored === ignored) {
      return { systemMessage: `${last.summary} (Not run again: the code has not changed since.)` };
    }
  }
  const blockedBefore = last?.tree === tree;

  const dropWorkspace = (id: string) =>
    call("DELETE", `/v0/workspaces/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(5_000)).catch(() => undefined);
  const saveCheck = (check: Omit<LastCheck, "tree" | "ignored">) => {
    save(checkFile, JSON.stringify({ tree, ignored, ...check } satisfies LastCheck));
    // From here on the last check says what is new; going back to the first snapshot is a change.
    save(startFile, "");
  };

  if (submodules) {
    // A diff names a submodule's commit but not its files, so a result could be about old ones.
    if (last?.workspaceId) await dropWorkspace(last.workspaceId);
    const summary = "testfaf: tests were not checked, git submodules and nested repositories are not supported.";
    saveCheck({ verdict: "none", summary });
    return { systemMessage: summary };
  }

  const sendDiff = async (from: string, workspaceId: string, baseRevisionId: string, mode: "affected" | "all") => {
    const diff = diffTrees(root, objects, from, tree);
    if (!diff) throw new ApiError("git cannot send these files unchanged (line endings, filters or encoding).");
    return (await call<SendCodeDiffResponse>("POST", "/v0/send_code_diff", { workspaceId, baseRevisionId, diff, mode })).run;
  };

  let inline = false;
  let uploadedId: string | undefined;
  const uploadAll = async (): Promise<RunTestResponse> => {
    const upload = (source: object) =>
      call<UploadTestResponse>("POST", "/v0/upload_test", { name: Path.basename(root), ...source });
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname);
    // A server in a container answers on localhost but cannot see this folder.
    let uploaded = local
      ? await upload({ sourceDir: root }).catch((err) => {
          if (err instanceof ApiError) return undefined;
          throw err;
        })
      : undefined;
    inline = uploaded === undefined;
    uploaded ??= await upload({ files: {} });
    const { workspaceId, revisionId } = uploaded;
    uploadedId = workspaceId;
    // As one diff from nothing, binary files, links and file modes arrive too.
    if (inline) return sendDiff(EMPTY_TREE, workspaceId, revisionId, "all");
    return call<RunTestResponse>("POST", "/v0/run_test", { workspaceId, revisionId, mode: "all" });
  };

  try {
    let run: RunTestResponse | undefined;
    if (last?.workspaceId && last.revisionId && last.tree !== tree && last.ignored === ignored) {
      run = await sendDiff(last.tree, last.workspaceId, last.revisionId, "affected").catch((err) => {
        // The workspace is gone or the diff does not apply: start over from a full upload.
        if (err instanceof ApiError) return undefined;
        throw err;
      });
      if (run) inline = last.inline ?? false;
    }
    if (!run) {
      run = await uploadAll();
      if (last?.workspaceId) await dropWorkspace(last.workspaceId);
      // Only trees from this upload on are compared again; the snapshot below writes this one anew.
      Fs.rmSync(objects, { recursive: true, force: true });
    }

    if (snapshotTree(root, objects).tree !== tree) {
      // Another process edited the checkout, so this result is not about the current code.
      await dropWorkspace(run.workspaceId);
      Fs.rmSync(checkFile, { force: true });
      return { systemMessage: "testfaf: tests were not checked, the code changed while they ran." };
    }

    const red = run.shards.filter((s) => !s.ok);
    const noTests = run.totalTestsInRepo === 0 && run.shards.length === 0;
    const timedOut = red.filter((s) => s.flakeStatus === "timeout");
    // Exit 127 with testfaf's own message: the server lacks the test tool, which no edit can fix.
    const noTool = red.filter((s) => s.exitCode === 127 && /not (found|installed)/i.test(s.stderr));
    const noResult = red.length > 0 && red.every((s) => timedOut.includes(s) || noTool.includes(s));
    const names = (shards: typeof red) => shards.flatMap((s) => s.files).slice(0, 5).join(", ");
    const summary = noTests
      ? "testfaf: found no tests, so nothing was checked."
      : [
          noResult ? "testfaf: no full result for the current code." : describe(run),
          ...(timedOut.length > 0 ? [`Timed out: ${names(timedOut)}.`] : []),
          ...(noTool.length > 0 ? [`The server lacks a test tool: ${noTool[0]!.stderr.trim().slice(0, 200)}`] : []),
          ...(inline ? ["The server got a copy without git-ignored files, such as installed packages."] : []),
        ].join(" ");
    const verdict = run.ok ? "green" : noTests || noResult ? "none" : "red";
    saveCheck({ verdict, summary, workspaceId: run.workspaceId, revisionId: run.revisionId, inline });
    if (verdict !== "red" || blockedBefore || input.stop_hook_active) return { systemMessage: summary };
    return {
      decision: "block",
      reason: `${summary}\nFix the code, or tell the user plainly that the tests do not pass. Do not say they pass.`,
    };
  } catch (err) {
    if (uploadedId) await dropWorkspace(uploadedId);
    const why = signal.aborted ? "the run took too long." : err instanceof Error ? err.message : String(err);
    const summary = `testfaf: tests were not checked, ${why}`;
    if (signal.aborted) {
      // Do not make the user wait again for the same code.
      if (last?.workspaceId) await dropWorkspace(last.workspaceId);
      saveCheck({ verdict: "none", summary });
    }
    return { systemMessage: summary };
  }
};

/** Reads the hook's JSON on stdin and writes its answer. Never fails: a broken check must not trap Claude. */
export const stopHookMain = async (): Promise<void> => {
  let output: HookOutput | undefined;
  try {
    output = await runStopHook(JSON.parse(await Bun.stdin.text()) as HookInput);
  } catch (err) {
    output = { systemMessage: `testfaf: tests were not checked, ${err instanceof Error ? err.message : String(err)}` };
  }
  if (output) console.log(JSON.stringify(output));
};
