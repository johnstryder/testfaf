import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { defaultTestfafConfig, makeTestfafConfigLayer } from "../src/config.ts";
import {
  parseCoreCount,
  SandboxBackend,
  SandboxBackendLive,
} from "../src/sandbox/backend.ts";
import { makeWebHandler } from "../src/server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const tempDir = () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-cores-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const withEnv = (vars: Record<string, string | undefined>, fn: () => void) => {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

describe("backendCores config", () => {
  test("each isolation backend reads its env var and respects overrides", () => {
    withEnv(
      {
        TESTFAF_PROCESS_CORES: undefined,
        TESTFAF_NAMESPACE_CORES: undefined,
        TESTFAF_FIRECRACKER_CORES: undefined,
        TESTFAF_CLOUDFLARE_CORES: undefined,
        TESTFAF_CF_CORES: undefined,
      },
      () => {
        expect(defaultTestfafConfig().backendCores).toEqual({});
      },
    );

    withEnv(
      {
        TESTFAF_PROCESS_CORES: "6",
        TESTFAF_NAMESPACE_CORES: "4",
        TESTFAF_FIRECRACKER_CORES: "2",
        TESTFAF_CLOUDFLARE_CORES: "1",
        TESTFAF_CF_CORES: "8",
      },
      () => {
        expect(defaultTestfafConfig().backendCores).toEqual({
          process: 6,
          namespace: 4,
          firecracker: 2,
          cloudflare: 1,
        });
        expect(
          defaultTestfafConfig({ backendCores: { cloudflare: 3 } }).backendCores,
        ).toEqual({
          process: 6,
          namespace: 4,
          firecracker: 2,
          cloudflare: 3,
        });
      },
    );

    withEnv(
      {
        TESTFAF_PROCESS_CORES: "0",
        TESTFAF_NAMESPACE_CORES: "-3",
        TESTFAF_FIRECRACKER_CORES: "2.5",
        TESTFAF_CLOUDFLARE_CORES: undefined,
        TESTFAF_CF_CORES: "4",
      },
      () => {
        expect(defaultTestfafConfig().backendCores).toEqual({
          cloudflare: 4,
        });
      },
    );
  });

  test("parseCoreCount accepts positive integers only", () => {
    expect(parseCoreCount("1\n")).toBe(1);
    expect(parseCoreCount("  16 \r\n")).toBe(16);
    expect(parseCoreCount("")).toBeUndefined();
    expect(parseCoreCount("0")).toBeUndefined();
    expect(parseCoreCount("-4")).toBeUndefined();
    expect(parseCoreCount("2.5")).toBeUndefined();
    expect(parseCoreCount("nproc: not found")).toBeUndefined();
  });
});

describe("one-time nproc probe and shard count C", () => {
  const startMockCloudflare = (opts: {
    nprocStdout: string;
    nprocExitCode?: number;
    failProbes?: number;
  }) => {
    let probeCalls = 0;
    let shardCalls = 0;
    let probeFileCount = -1;
    let remainingFailures = opts.failProbes ?? 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          cmd: Array<string>;
          files: Array<{ path: string; contentBase64: string }>;
          slot?: number;
        };
        if (body.cmd.length === 1 && body.cmd[0] === "nproc") {
          probeCalls++;
          probeFileCount = body.files.length;
          if (remainingFailures > 0) {
            remainingFailures--;
            return new Response("temporary outage", { status: 503 });
          }
          return Response.json({
            exitCode: opts.nprocExitCode ?? 0,
            stdout: opts.nprocStdout,
            stderr: "",
            durationMs: 2,
            timedOut: false,
          });
        }
        shardCalls++;
        const tmp = tempDir();
        for (const f of body.files) {
          const abs = Path.join(tmp, f.path);
          Fs.mkdirSync(Path.dirname(abs), { recursive: true });
          Fs.writeFileSync(abs, Buffer.from(f.contentBase64, "base64"));
        }
        const proc = Bun.spawnSync(body.cmd, { cwd: tmp, stdout: "pipe", stderr: "pipe" });
        return Response.json({
          exitCode: proc.exitCode,
          stdout: proc.stdout.toString("utf-8"),
          stderr: proc.stderr.toString("utf-8"),
          durationMs: 5,
          timedOut: false,
        });
      },
    });
    cleanups.push(() => server.stop(true));
    return {
      url: `http://127.0.0.1:${server.port}`,
      get probeCalls() {
        return probeCalls;
      },
      get shardCalls() {
        return shardCalls;
      },
      get probeFileCount() {
        return probeFileCount;
      },
    };
  };

  const makeFiles = (n: number): Record<string, string> => {
    const files: Record<string, string> = { "package.json": "{}" };
    for (let i = 1; i <= n; i++) {
      files[`test/t${i}.test.ts`] =
        `import { expect, test } from "bun:test"; test("t${i}", () => expect(${i}).toBe(${i}));\n`;
    }
    return files;
  };

  test("configured backendCores sets C for shard count without probing", async () => {
    const mock = startMockCloudflare({ nprocStdout: "8\n" });
    const web = makeWebHandler({
      dataDir: tempDir(),
      cloudflareSandboxUrl: mock.url,
      backendCores: { process: 2, cloudflare: 1 },
    });
    cleanups.push(() => web.dispose());
    const post = async (path: string, body: unknown) =>
      (await web
        .handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        .then((r) => r.json())) as any;

    const up = await post("/v0/upload_test", { runner: "bun", files: makeFiles(4) });

    // Process backend: C = 2 caps both default shards and explicit shards > C.
    const procDefault = await post("/v0/run_test", {
      workspaceId: up.workspaceId,
      isolation: "process",
      noCache: true,
    });
    expect([procDefault.ok, procDefault.shards.length]).toEqual([true, 2]);

    const procCapped = await post("/v0/run_test", {
      workspaceId: up.workspaceId,
      isolation: "process",
      shards: 4,
      noCache: true,
    });
    expect([procCapped.ok, procCapped.shards.length]).toEqual([true, 2]);

    // Cloudflare backend: C = 1 runs 1 shard and never sends an nproc probe.
    const cfRun = await post("/v0/run_test", {
      workspaceId: up.workspaceId,
      isolation: "cloudflare",
      noCache: true,
    });
    expect([cfRun.ok, cfRun.shards.length]).toEqual([true, 1]);
    expect(mock.probeCalls).toBe(0);
    expect(mock.shardCalls).toBe(1);
  });

  test("unset backendCores probes nproc once inside the sandbox, caches C, and uses it for shards", async () => {
    const mock = startMockCloudflare({ nprocStdout: "1\n" });
    const web = makeWebHandler({
      dataDir: tempDir(),
      maxConcurrency: 8,
      cloudflareSandboxUrl: mock.url,
      backendCores: {},
    });
    cleanups.push(() => web.dispose());
    const post = async (path: string, body: unknown) =>
      (await web
        .handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        .then((r) => r.json())) as any;

    const up = await post("/v0/upload_test", { runner: "bun", files: makeFiles(4) });

    const first = await post("/v0/run_test", {
      workspaceId: up.workspaceId,
      isolation: "cloudflare",
      noCache: true,
    });
    expect([first.ok, first.shards.length]).toEqual([true, 1]);
    expect(mock.probeCalls).toBe(1);
    expect(mock.probeFileCount).toBe(0);
    expect(mock.shardCalls).toBe(1);

    // Second run reuses cached C without probing again.
    const second = await post("/v0/run_test", {
      workspaceId: up.workspaceId,
      isolation: "cloudflare",
      noCache: true,
    });
    expect([second.ok, second.shards.length]).toEqual([true, 1]);
    expect(mock.probeCalls).toBe(1);
    expect(mock.shardCalls).toBe(2);
  });

  test("probed C greater than local maxConcurrency is not capped by local CPUs", async () => {
    const mock = startMockCloudflare({ nprocStdout: "3\n" });
    const web = makeWebHandler({
      dataDir: tempDir(),
      maxConcurrency: 1,
      cloudflareSandboxUrl: mock.url,
      backendCores: {},
    });
    cleanups.push(() => web.dispose());
    const post = async (path: string, body: unknown) =>
      (await web
        .handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        .then((r) => r.json())) as any;

    const up = await post("/v0/upload_test", { runner: "bun", files: makeFiles(4) });
    const run = await post("/v0/run_test", {
      workspaceId: up.workspaceId,
      isolation: "cloudflare",
      noCache: true,
    });
    expect([run.ok, run.shards.length]).toEqual([true, 3]);
    expect(mock.probeCalls).toBe(1);
    expect(mock.shardCalls).toBe(3);
  });

  test("concurrent effectiveCores calls deduplicate into one probe and do not cache SandboxError", async () => {
    const mock = startMockCloudflare({ nprocStdout: "4\n", failProbes: 1 });
    const layer = SandboxBackendLive.pipe(
      Layer.provide(
        makeTestfafConfigLayer({
          dataDir: tempDir(),
          cloudflareSandboxUrl: mock.url,
          backendCores: {},
        }),
      ),
    );

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const sandbox = yield* SandboxBackend;
        const failed = yield* Effect.exit(sandbox.effectiveCores("cloudflare"));
        const [a, b] = yield* Effect.all(
          [sandbox.effectiveCores("cloudflare"), sandbox.effectiveCores("cloudflare")],
          { concurrency: "unbounded" },
        );
        return { failedTag: failed._tag, a, b };
      }).pipe(Effect.provide(layer)),
    );

    expect(results).toEqual({ failedTag: "Failure", a: 4, b: 4 });
    // 1 failed attempt (not cached) + 1 deduplicated successful probe.
    expect(mock.probeCalls).toBe(2);
  });

  test("unparseable or non-zero nproc output falls back to 1 and caches it", async () => {
    const mock = startMockCloudflare({ nprocStdout: "", nprocExitCode: 127 });
    const layer = SandboxBackendLive.pipe(
      Layer.provide(
        makeTestfafConfigLayer({
          dataDir: tempDir(),
          cloudflareSandboxUrl: mock.url,
          backendCores: {},
        }),
      ),
    );

    const [first, second] = await Effect.runPromise(
      Effect.gen(function* () {
        const sandbox = yield* SandboxBackend;
        return [
          yield* sandbox.effectiveCores("cloudflare"),
          yield* sandbox.effectiveCores("cloudflare"),
        ] as const;
      }).pipe(Effect.provide(layer)),
    );

    expect([first, second]).toEqual([1, 1]);
    expect(mock.probeCalls).toBe(1);
  });
});
