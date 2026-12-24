import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { desiredShardCount } from "../src/services/orchestrator.ts";

const root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-vitest-sharding-"));
const web = makeWebHandler({ dataDir: Path.join(root, "data"), maxConcurrency: 4 });
afterAll(async () => {
  await web.dispose();
  Fs.rmSync(root, { recursive: true, force: true });
});

const post = async (path: string, body: unknown) =>
  (await (
    await web.handler(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )
  ).json()) as any;

const PASS = `import { expect, test } from "vitest";\ntest("ok", () => expect(1 + 1).toBe(2));\n`;

describe("vitest local sharding and worker budget", () => {
  test("desiredShardCount keeps local vitest in one process when shards is omitted", () => {
    const base = {
      runner: "vitest" as const,
      supportsSharding: true,
      filter: undefined,
      requestedShards: undefined,
      maxConcurrency: 20,
      selectedCount: 185,
    };
    expect(desiredShardCount({ ...base, isolation: "process" })).toBe(1);
    expect(desiredShardCount({ ...base, isolation: "namespace" })).toBe(1);
    // Remote / VM backends still shard across slots.
    expect(desiredShardCount({ ...base, isolation: "firecracker" })).toBe(20);
    expect(desiredShardCount({ ...base, isolation: "cloudflare" })).toBe(20);
    // Explicit shards are honored on local isolation too.
    expect(desiredShardCount({ ...base, isolation: "process", requestedShards: 4 })).toBe(4);
    expect(desiredShardCount({ ...base, isolation: "process", requestedShards: 4, selectedCount: 2 })).toBe(2);
    // Other runners keep sharding locally.
    expect(desiredShardCount({ ...base, runner: "bun", isolation: "process" })).toBe(20);
    expect(desiredShardCount({ ...base, runner: "jest", isolation: "process" })).toBe(20);
  });

  test("vitest buildShardCommand scales --maxWorkers to jobs / shardCount, capped by file count", async () => {
    const detector = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* RunnerDetector;
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
    const files = (n: number) => Array.from({ length: n }, (_, i) => `t${i}.test.ts`);
    const workersOf = (opts: { files: Array<string>; shardCount: number; jobs?: number }) => {
      const { cmd } = detector.buildShardCommand({
        rootDir: "/x",
        runner: "vitest",
        shardIndex: 0,
        ...opts,
      });
      return cmd.find((a) => a.startsWith("--maxWorkers="));
    };

    expect(workersOf({ files: files(20), shardCount: 1, jobs: 4 })).toBe("--maxWorkers=4");
    expect(workersOf({ files: files(3), shardCount: 1, jobs: 20 })).toBe("--maxWorkers=3");
    expect(workersOf({ files: files(10), shardCount: 4, jobs: 20 })).toBe("--maxWorkers=5");
    expect(workersOf({ files: files(10), shardCount: 4, jobs: 4 })).toBe("--maxWorkers=1");
    expect(workersOf({ files: files(5), shardCount: 1 })).toBe("--maxWorkers=1");
  });

  test("end-to-end: omitted shards runs local vitest in one shard, explicit shards still shards", async () => {
    const dir = Fs.mkdtempSync(Path.join(root, "proj-"));
    Fs.writeFileSync(Path.join(dir, "package.json"), `{"type":"module","devDependencies":{"vitest":"*"}}`);
    const names = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"];
    for (const f of names) Fs.writeFileSync(Path.join(dir, f), PASS);
    Fs.symlinkSync(Path.resolve(import.meta.dir, "../node_modules"), Path.join(dir, "node_modules"));

    const { workspaceId } = await post("/v0/upload_test", { runner: "vitest", sourceDir: dir });

    const auto = await post("/v0/run_test", { workspaceId, runner: "vitest", mode: "all" });
    expect(auto.ok).toBe(true);
    expect(auto.passed).toBe(4);
    expect(auto.shards.length).toBe(1);
    expect(auto.shards[0].files).toEqual(names);

    const warm = await post("/v0/run_test", { workspaceId, runner: "vitest", mode: "all" });
    expect([warm.ok, warm.cachedShards, warm.executedShards]).toEqual([true, 1, 0]);

    const explicit = await post("/v0/run_test", { workspaceId, runner: "vitest", mode: "all", shards: 2 });
    expect(explicit.ok).toBe(true);
    expect(explicit.passed).toBe(4);
    expect(explicit.shards.length).toBe(2);
  }, 60_000);
});
