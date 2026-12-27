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
import { collectWorkspaceFiles, DEFAULT_TESTFAF_URL } from "./ci.ts";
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
  readonly workspaceId: string;
  readonly revisionId: string;
  readonly ok: boolean;
  readonly summary: string;
  /** The server cannot see this folder, so it was sent the files git does not ignore. */
  readonly inline: boolean;
}

/** Below the hook's 600 s timeout in plugin.json, so the user is told instead of cut off. */
const CHECK_TIMEOUT_MS = 570_000;
const HEALTH_TIMEOUT_MS = 3_000;

class ApiError extends Error {}

const git = (cwd: string, args: ReadonlyArray<string>, env: Record<string, string> = {}): Buffer => {
  const res = Bun.spawnSync(["git", ...args], {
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

/** The git tree id of every file that is not ignored, as it is on disk. The user's index is not touched. */
const snapshotTree = (root: string): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-index-"));
  try {
    const index = Path.join(dir, "index");
    const current = Path.resolve(root, git(root, ["rev-parse", "--git-path", "index"]).toString().trim());
    // Starting from the real index, git only reads the files that changed.
    if (Fs.existsSync(current)) {
      Fs.copyFileSync(current, index);
      // Git re-reads files as new as the index; a newer copy would hide an edit from that second.
      const written = Math.floor(Fs.statSync(current).mtimeMs / 1000);
      Fs.utimesSync(index, written, written);
    }
    git(root, ["add", "-A"], { GIT_INDEX_FILE: index });
    return git(root, ["write-tree"], { GIT_INDEX_FILE: index }).toString().trim();
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** The diff between two trees, or undefined when it cannot be sent as JSON text. */
const diffTrees = (root: string, from: string, to: string): string | undefined => {
  try {
    const diff = git(root, [
      "-c", "core.quotePath=false",
      "diff", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
      "--src-prefix=a/", "--dst-prefix=b/", from, to,
    ]);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(diff);
  } catch {
    return undefined;
  }
};

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What ran, in words. Says so whenever it was less than the full suite. */
const describeScope = (run: RunTestResponse): string => {
  const partial = run.suites.some((s) => s.selection.coverage !== "full");
  if (!partial) return `The full suite ran (${plural(run.totalTestsInRepo, "test file")}).`;
  if (run.totalTestsSelected === 0) {
    return `No test ran: none of the ${plural(run.totalTestsInRepo, "test file")} is linked to this change.`;
  }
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
): Promise<HookOutput | undefined> => {
  const root = gitLine(input.cwd ?? process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;

  const baseUrl = (env.TESTFAF_URL || DEFAULT_TESTFAF_URL).replace(/\/+$/, "");
  const stateDir = env.CLAUDE_PLUGIN_DATA || Path.join(Os.homedir(), ".cache", "testfaf", "stop-hook");
  const stateFile = (kind: string, id: string) =>
    Path.join(stateDir, `${kind}-${Crypto.createHash("sha256").update(id).digest("hex").slice(0, 24)}`);
  const startFile = stateFile("start", `${input.session_id ?? ""}\0${root}`);
  const checkFile = stateFile("check", `${baseUrl}\0${root}`);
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
    if (!Fs.existsSync(startFile)) save(startFile, snapshotTree(root));
    return undefined;
  }

  const tree = snapshotTree(root);
  const start = load(startFile) ?? gitLine(root, ["rev-parse", "HEAD^{tree}"]);
  if (tree === start) return undefined;

  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      signal,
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
  if (last?.tree === tree) {
    if (last.ok) return undefined;
    // Claude was already sent back for this exact code. A second try in the same turn does run
    // again, since something git ignores (an install, a config file) may have fixed it.
    if (!input.stop_hook_active) {
      return { systemMessage: `${last.summary} (Not run again: the code has not changed since.)` };
    }
  }

  const dropWorkspace = (id: string) =>
    call("DELETE", `/v0/workspaces/${encodeURIComponent(id)}`).catch(() => undefined);

  const sendDiff = async (from: LastCheck): Promise<RunTestResponse | undefined> => {
    const diff = diffTrees(root, from.tree, tree);
    if (!diff) return undefined;
    try {
      const { run } = await call<SendCodeDiffResponse>("POST", "/v0/send_code_diff", {
        workspaceId: from.workspaceId,
        baseRevisionId: from.revisionId,
        diff,
      });
      return run;
    } catch (err) {
      // The workspace is gone or the diff does not apply: start over from a full upload.
      if (err instanceof ApiError) return undefined;
      throw err;
    }
  };

  let inline = false;
  const uploadAll = async (): Promise<RunTestResponse> => {
    const upload = (source: object) =>
      call<UploadTestResponse>("POST", "/v0/upload_test", { name: Path.basename(root), ...source });
    const uploadFiles = () => {
      inline = true;
      return upload({ files: collectWorkspaceFiles(root).files });
    };
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname);
    // A server in a container answers on localhost but cannot see this folder.
    const uploaded = local
      ? await upload({ sourceDir: root }).catch((err) => {
          if (err instanceof ApiError) return uploadFiles();
          throw err;
        })
      : await uploadFiles();
    if (last) await dropWorkspace(last.workspaceId);
    try {
      return await call<RunTestResponse>("POST", "/v0/run_test", {
        workspaceId: uploaded.workspaceId,
        revisionId: uploaded.revisionId,
        mode: "all",
      });
    } catch (err) {
      await dropWorkspace(uploaded.workspaceId);
      throw err;
    }
  };

  try {
    const fromDiff = last && last.tree !== tree ? await sendDiff(last) : undefined;
    if (fromDiff) inline = last?.inline ?? false;
    const run = fromDiff ?? (await uploadAll());

    if (snapshotTree(root) !== tree) {
      // Another process edited the checkout, so this result is not about the current code.
      await dropWorkspace(run.workspaceId);
      Fs.rmSync(checkFile, { force: true });
      return { systemMessage: "testfaf: tests were not checked, the code changed while they ran." };
    }

    const noTests = run.totalTestsInRepo === 0 && run.shards.length === 0;
    const summary = noTests
      ? "testfaf: found no tests, so nothing was checked."
      : `${describe(run)}${inline ? " The server got a copy without binary or git-ignored files, such as installed packages." : ""}`;
    save(
      checkFile,
      JSON.stringify({
        tree,
        workspaceId: run.workspaceId,
        revisionId: run.revisionId,
        ok: run.ok,
        summary,
        inline,
      } satisfies LastCheck),
    );
    if (run.ok || noTests || input.stop_hook_active) return { systemMessage: summary };
    return {
      decision: "block",
      reason: `${summary}\nFix the code, or tell the user plainly that the tests do not pass. Do not say they pass.`,
    };
  } catch (err) {
    const why = signal.aborted ? "the run took too long" : err instanceof Error ? err.message : String(err);
    return { systemMessage: `testfaf: tests were not checked, ${why}` };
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
