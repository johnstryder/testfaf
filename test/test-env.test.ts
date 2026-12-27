import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import type { TestfafConfigData } from "../src/config.ts";
import { SandboxBackend } from "../src/sandbox/backend.ts";
import { makeCoreServicesLayer, makeWebHandler } from "../src/server.ts";

const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-env-"));
const rootDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-env-root-"));
afterAll(() => {
  for (const d of [dataDir, rootDir]) Fs.rmSync(d, { recursive: true, force: true });
});

const exec = (
  cmd: ReadonlyArray<string>,
  isolation: "process" | "namespace" = "process",
  overrides: Partial<TestfafConfigData> = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sandbox = yield* SandboxBackend;
      return yield* sandbox.execute({ rootDir, cmd, env: { FROM_RUNNER: "1" }, isolation, timeoutMs: 20_000 });
    }).pipe(Effect.provide(makeCoreServicesLayer({ dataDir, ...overrides }))),
  );

const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

const SECRETS = {
  TESTFAF_API_TOKEN: "s3cret-api",
  TESTFAF_CF_SANDBOX_TOKEN: "s3cret-cf",
  AWS_SECRET_ACCESS_KEY: "s3cret-aws",
  GITHUB_TOKEN: "s3cret-gh",
  SSH_AUTH_SOCK: "s3cret-ssh",
};
const canUnshare =
  Bun.which("unshare") !== null &&
  Bun.spawnSync(["unshare", "--user", "--map-root-user", "--pid", "--fork", "--mount-proc", "true"]).exitCode === 0;

describe("the environment of tests", () => {
  for (const isolation of ["process", "namespace"] as const) {
    test.skipIf(isolation === "namespace" && !canUnshare)(`${isolation}: no server secrets, but what toolchains need`, async () => {
      const { stdout } = await withEnv({ ...SECRETS, JAVA_HOME: "/opt/jdk", LC_TIME: "C" }, () => exec(["env"], isolation));
      expect(stdout).not.toContain("s3cret");
      for (const line of [`PATH=${process.env.PATH}`, `HOME=${process.env.HOME}`, "JAVA_HOME=/opt/jdk", "LC_TIME=C", "FROM_RUNNER=1"]) {
        expect(stdout.split("\n")).toContain(line);
      }
    });
  }

  test("TESTFAF_PASS_ENV adds names and prefixes", async () => {
    const vars = { ...SECRETS, DATABASE_URL: "db", OTHER: "o" };
    const { stdout } = await withEnv(vars, () => exec(["env"], "process", { passEnv: ["DATABASE_URL", "AWS_*"] }));
    expect(stdout).toContain("DATABASE_URL=db");
    expect(stdout).toContain("s3cret-aws");
    expect(stdout).not.toContain("s3cret-gh");
    expect(stdout).not.toContain("OTHER=");
  });

  test("* passes everything but testfaf's own tokens", async () => {
    const { stdout } = await withEnv(SECRETS, () => exec(["env"], "process", { passEnv: ["*"] }));
    expect(stdout).toContain("s3cret-gh");
    expect(stdout).not.toContain("s3cret-api");
    expect(stdout).not.toContain("s3cret-cf");
  });
});

describe("test output", () => {
  test("300 MB of it does not fill the server's memory", async () => {
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    let peak = before;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
    const res = await exec(["sh", "-c", "head -c 314572800 /dev/zero | tr '\\0' x; exit 3"]);
    clearInterval(timer);
    peak = Math.max(peak, process.memoryUsage().rss);
    expect(res.exitCode).toBe(3);
    expect(res.stdout).toEndWith(`x\n... [truncated ${314572800 - 128 * 1024} chars]`);
    expect((peak - before) / 1048576).toBeLessThan(150);
  });

  test("short output is kept whole, across split characters", async () => {
    const res = await exec(["sh", "-c", "printf '\\303'; sleep 0.05; printf '\\251 ok'; echo err >&2"]);
    expect(res.stdout).toBe("é ok");
    expect(res.stderr).toBe("err\n");
  });
});

test("a pass is not reused once its variable is no longer passed", async () => {
  const run = async (passEnv: ReadonlyArray<string>, body: object) => {
    const web = makeWebHandler({ dataDir, apiToken: "", passEnv });
    const post = async (path: string, json: object): Promise<any> => {
      const headers = { "content-type": "application/json" };
      return (await web.handler(new Request(`http://local${path}`, { method: "POST", headers, body: JSON.stringify(json) }))).json();
    };
    try {
      const { workspaceId } = "files" in body ? await post("/v0/upload_test", body) : (body as { workspaceId: string });
      return { workspaceId, ...(await post("/v0/run_test", { workspaceId })) };
    } finally {
      await web.dispose();
    }
  };
  await withEnv({ DATABASE_URL: "postgres://x" }, async () => {
    const files = { "a.test.ts": `import { expect, test } from "bun:test";\ntest("db", () => expect(process.env.DATABASE_URL).toBeDefined());\n` };
    const first = await run(["DATABASE_URL"], { files });
    expect(first.ok).toBe(true);
    expect((await run(["DATABASE_URL"], { workspaceId: first.workspaceId })).cachedShards).toBe(1);
    expect((await run([], { workspaceId: first.workspaceId })).ok).toBe(false);
  });
});
