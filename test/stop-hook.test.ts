import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import plugin from "../.claude-plugin/plugin.json";
import { makeWebHandler } from "../src/server.ts";
import { runStopHook, type HookInput } from "../src/stop-hook.ts";

const tmp = (name: string) => Fs.mkdtempSync(Path.join(Os.tmpdir(), `testfaf-stop-hook-${name}-`));

let data: string;
let app: ReturnType<typeof makeWebHandler>;
let server: ReturnType<typeof Bun.serve>;
/** Requests the server got, other than health checks. */
let calls: Array<string> = [];
/** When set, answers instead of the server. */
let intercept: ((path: string, req: Request) => Response | Promise<Response | undefined> | undefined) | undefined;

let repo: string;
let state: string;

const write = (file: string, text: string) => {
  Fs.mkdirSync(Path.dirname(Path.join(repo, file)), { recursive: true });
  Fs.writeFileSync(Path.join(repo, file), text);
};
const git = (...args: Array<string>) => {
  const res = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  return res.stdout.toString();
};
const fn = (name: string, op: string) => write(`src/${name}.ts`, `export const ${name} = (a: number, b: number) => a ${op} b;\n`);
const hook = (input: HookInput = {}, env: Record<string, string> = {}, timeoutMs?: number) =>
  runStopHook(
    { hook_event_name: "Stop", session_id: "s1", cwd: repo, ...input },
    { TESTFAF_URL: server.url.origin, CLAUDE_PLUGIN_DATA: state, ...env },
    timeoutMs,
  );
const start = () => hook({ hook_event_name: "SessionStart" });

beforeAll(() => {
  data = tmp("data");
  app = makeWebHandler({ dataDir: data, maxConcurrency: 2, apiToken: "" });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path !== "/health") calls.push(path);
      return (await intercept?.(path, req)) ?? app.handler(req);
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  await app.dispose();
  Fs.rmSync(data, { recursive: true, force: true });
});

beforeEach(() => {
  repo = Fs.realpathSync(tmp("repo"));
  state = tmp("state");
  calls = [];
  intercept = undefined;
  git("init", "-q");
  write("package.json", '{ "name": "app", "type": "module" }\n');
  fn("add", "+");
  fn("mul", "*");
  for (const [name, want] of [["add", 3], ["mul", 2]] as const) {
    write(
      `test/${name}.test.ts`,
      `import { expect, test } from "bun:test";\nimport { ${name} } from "../src/${name}.ts";\ntest("${name} works", () => expect(${name}(1, 2)).toBe(${want}));\n`,
    );
  }
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(() => {
  Fs.rmSync(repo, { recursive: true, force: true });
  Fs.rmSync(state, { recursive: true, force: true });
});

describe("stop hook", () => {
  test("blocks once on red, then only tells the user", async () => {
    await start();
    fn("add", "-");

    const first = await hook();
    expect(first?.decision).toBe("block");
    expect(first?.reason).toContain("red, 1 passed, 1 failed. The full suite ran (2 test files).");
    expect(first?.reason).toContain("test/add.test.ts::add works");

    calls = [];
    const again = await hook({ stop_hook_active: true });
    expect(calls).toEqual([]);
    expect(again?.decision).toBeUndefined();
    expect(again?.systemMessage).toContain("red");

    // A later turn that leaves the code alone is not blocked and runs nothing.
    calls = [];
    const later = await hook();
    expect(later?.decision).toBeUndefined();
    expect(later?.systemMessage).toContain("has not changed since");
    expect(calls).toEqual([]);
  });

  test("allows a green change, sends later edits as a diff and says when only affected tests ran", async () => {
    await start();
    write("src/add.ts", "export const add = (a: number, b: number) => b + a;\n");
    expect(await hook()).toEqual({
      systemMessage: "testfaf: the current code is green, 2 passed, 0 failed. The full suite ran (2 test files).",
    });

    calls = [];
    expect(await hook()).toBeUndefined();
    expect(calls).toEqual([]);

    fn("mul", "+");
    const red = await hook();
    expect(calls).toEqual(["/v0/send_code_diff"]);
    expect(red?.decision).toBe("block");
    expect(red?.reason).toContain("Only affected tests ran (1 of 2 test files), not the full suite.");

    fn("mul", "*");
    expect((await hook())?.systemMessage).toContain("green, 1 passed, 0 failed. Only affected tests ran (1 of 2 test files)");
  });

  test("checks work that was committed, and new files, without touching the index", async () => {
    await start();
    fn("add", "-");
    git("commit", "-qam", "break add");
    expect((await hook())?.decision).toBe("block");

    fn("add", "+");
    write("test/new.test.ts", 'import { expect, test } from "bun:test";\ntest("new", () => expect(1).toBe(2));\n');
    const before = git("status", "--porcelain");
    expect((await hook())?.reason).toContain("test/new.test.ts::new");
    expect(git("status", "--porcelain")).toBe(before);
  });

  test("sees a same-length edit made in the same second as the commit", async () => {
    const second = Math.floor(Date.now() / 1000) - 3600;
    const file = Path.join(repo, "src/add.ts");
    git("config", "core.trustctime", "false");
    Fs.utimesSync(file, second, second);
    git("add", "-A");
    Fs.utimesSync(Path.join(repo, ".git/index"), second, second);
    await start();
    fn("add", "-");
    Fs.utimesSync(file, second, second);
    expect((await hook())?.decision).toBe("block");
  });

  test("does nothing when the session changed nothing, even in a dirty checkout", async () => {
    fn("add", "-");
    await start();
    expect(await hook()).toBeUndefined();
    expect(calls).toEqual([]);
    // Without a recorded start (the plugin was turned on mid-session), HEAD is the start.
    expect((await hook({ session_id: "s2" }))?.decision).toBe("block");
  });

  test("does nothing outside git, with no server, or when another service has the port", async () => {
    await start();
    fn("add", "-");
    expect(await hook({ cwd: state })).toBeUndefined();
    expect(await hook({}, { TESTFAF_URL: "http://127.0.0.1:1" })).toBeUndefined();
    intercept = () => new Response("<html>another dev server</html>");
    expect(await hook()).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("never blocks when the check itself fails", async () => {
    await start();
    fn("add", "-");
    intercept = (path) => (path === "/health" ? undefined : new Response("nope", { status: 401 }));
    const out = await hook();
    expect(out?.decision).toBeUndefined();
    expect(out?.systemMessage).toContain("tests were not checked");
    expect(out?.systemMessage).toContain("401");
  });

  test("uploads again when the server lost the workspace", async () => {
    await start();
    write("src/add.ts", "export const add = (a: number, b: number) => b + a;\n");
    await hook();
    for (const file of Fs.readdirSync(state).filter((f) => f.startsWith("check-"))) {
      const path = Path.join(state, file);
      Fs.writeFileSync(path, JSON.stringify({ ...JSON.parse(Fs.readFileSync(path, "utf-8")), workspaceId: "ws_gone" }));
    }
    fn("add", "-");
    expect((await hook())?.reason).toContain("The full suite ran");
  });

  test("sends the exact files, binary ones too, to a server that cannot see the folder", async () => {
    await start();
    write("data.bin", "\0\x01broken");
    write("test/bin.test.ts", 'import { expect, test } from "bun:test";\ntest("bin", async () => expect(await Bun.file("data.bin").text()).toBe("ok"));\n');
    intercept = async (path, req) =>
      path === "/v0/upload_test" && (await req.clone().text()).includes('"sourceDir"')
        ? new Response('{"message":"sourceDir does not exist"}', { status: 400 })
        : undefined;
    const out = await hook();
    expect(out?.decision).toBe("block");
    expect(out?.reason).toContain("2 passed, 1 failed");
    expect(out?.reason).toContain("test/bin.test.ts::bin");
    expect(out?.reason).toContain("without git-ignored files");
  });

  test("uploads again when a file git ignores changed", async () => {
    write(".gitignore", "gen/\n");
    write("gen/v.ts", "export const v = 1;\n");
    write("test/gen.test.ts", 'import { expect, test } from "bun:test";\nimport { v } from "../gen/v.ts";\ntest("gen", () => expect(v).toBe(1));\n');
    expect((await hook())?.systemMessage).toContain("green");
    write("gen/v.ts", "export const v = 22;\n");
    write("notes.txt", "hi\n");
    expect((await hook())?.reason).toContain("test/gen.test.ts::gen");
  });

  test("does not block on a timeout, cleans up, and does not wait again for the same code", async () => {
    await start();
    fn("add", "-");
    intercept = (path) => (path === "/v0/run_test" ? Bun.sleep(3_000).then(() => undefined) : undefined);
    const out = await hook({}, {}, 1_000);
    expect(out).toEqual({ systemMessage: "testfaf: tests were not checked, the run took too long." });
    expect(calls.at(-1)).toStartWith("/v0/workspaces/");
    calls = [];
    expect(await hook()).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("checks code that went back to the red start of the session", async () => {
    fn("add", "-");
    await start();
    fn("add", "+");
    expect((await hook())?.systemMessage).toContain("green");
    fn("add", "-");
    expect((await hook())?.decision).toBe("block");
  });

  test("checks edits to files hidden with skip-worktree or assume-unchanged", async () => {
    await start();
    git("update-index", "--skip-worktree", "src/add.ts");
    git("update-index", "--assume-unchanged", "src/mul.ts");
    fn("add", "-");
    fn("mul", "+");
    expect((await hook())?.reason).toContain("0 passed, 2 failed");
  });

  test("does not block when the server only lacks the test tool or timed out", async () => {
    await start();
    fn("add", "-");
    let shard: object = { exitCode: 127, stderr: "[testfaf] cmake is not installed" };
    intercept = async (path, req) => {
      if (path !== "/v0/run_test" && path !== "/v0/send_code_diff") return undefined;
      const body = await (await app.handler(req)).json();
      const run = body.run ?? body;
      run.shards = run.shards.map((s: { ok: boolean }) => (s.ok ? s : { ...s, ...shard }));
      return Response.json(body);
    };
    const noTool = await hook();
    expect(noTool?.decision).toBeUndefined();
    expect(noTool?.systemMessage).toContain("cmake is not installed");
    shard = { flakeStatus: "timeout" };
    write("notes.txt", "hi\n");
    const timeout = await hook();
    expect(timeout?.decision).toBeUndefined();
    expect(timeout?.systemMessage).toContain("Timed out: test/add.test.ts.");
  });

  test("does not vouch for files git stores with other bytes", async () => {
    await start();
    write(".gitattributes", "*.txt text eol=lf\n");
    write("crlf.txt", "a\r\n");
    intercept = async (path, req) =>
      path === "/v0/upload_test" && (await req.clone().text()).includes('"sourceDir"')
        ? new Response("{}", { status: 400 })
        : undefined;
    expect((await hook())?.systemMessage).toContain("git cannot send these files unchanged");
  });

  test("says that submodules are not checked", async () => {
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", repo, "sub");
    expect((await hook())?.systemMessage).toContain("git submodules and nested repositories are not supported");
    expect(calls).toEqual([]);
  });

  test("does not vouch for code that changed during the run", async () => {
    await start();
    write("src/add.ts", "export const add = (a: number, b: number) => b + a;\n");
    intercept = (path) => {
      if (path === "/v0/run_test") fn("mul", "+");
      return undefined;
    };
    expect((await hook())?.systemMessage).toContain("the code changed while they ran");
    intercept = undefined;
    expect((await hook())?.decision).toBe("block");
  });

  test("does not block a project without tests", async () => {
    Fs.rmSync(Path.join(repo, "test"), { recursive: true });
    const out = await hook();
    expect(out?.decision).toBeUndefined();
    expect(out?.systemMessage).toContain("found no tests");
  });

  test("the plugin's own command blocks through the CLI, and exits 0 on bad input", async () => {
    await start();
    fn("add", "-");
    // The project's own Bun settings must not reach the hook.
    write("bunfig.toml", 'preload = ["./boom.ts"]\n');
    write("boom.ts", 'throw new Error("boom");\n');
    const run = async (stdin: string) => {
      const proc = Bun.spawn(["sh", "-c", plugin.hooks.Stop[0]!.hooks[0]!.command], {
        env: {
          ...process.env,
          PATH: `${Path.dirname(process.execPath)}:${process.env.PATH}`,
          CLAUDE_PLUGIN_ROOT: Path.resolve(import.meta.dir, ".."),
          CLAUDE_PLUGIN_DATA: state,
          TESTFAF_URL: server.url.origin,
        },
        cwd: repo,
        stdin: Buffer.from(stdin),
        stdout: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      return { code: await proc.exited, out: JSON.parse(out) };
    };
    const blocked = await run(JSON.stringify({ hook_event_name: "Stop", session_id: "s1", cwd: repo }));
    expect(blocked.code).toBe(0);
    expect(blocked.out.decision).toBe("block");
    const bad = await run("not json");
    expect(bad.code).toBe(0);
    expect(bad.out.decision).toBeUndefined();
  });
});
