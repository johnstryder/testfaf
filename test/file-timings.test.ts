import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { parseFileTimings, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { normalizeGitUrl, repoIdFor } from "../src/services/snapshot-store.ts";

test("bun: each file's time is the sum of its tests' times", () => {
  const stderr = [
    "bun test v1.4.5 (a7733435c)",
    "",
    "a.test.ts:",
    "(pass) a [30.31ms]",
    "(pass) group > b [0.02ms]",
    "(skip) skipped",
    "",
    "sub/b.test.ts:",
    "\u001b[31m(fail)\u001b[0m c [60.17ms]",
    "error: expect(received).toBe(expected)",
    "(pass) d [1.50s]",
    "",
    "other.test.ts:",
    "(pass) not ours [5.00ms]",
    "",
    " 3 pass",
  ].join("\n");
  expect(parseFileTimings("bun", "", stderr, ["a.test.ts", "sub/b.test.ts"])).toEqual({
    "a.test.ts": 30.33,
    "sub/b.test.ts": 1560.17,
  });
});

test("bun: parses file headers wrapped in GitHub Actions ::group:: annotations", () => {
  const stderr = [
    "bun test v1.4.5 (a7733435c)",
    "",
    "::group::a.test.ts:",
    "(pass) a [30.31ms]",
    "(pass) b [1.20ms]",
    "",
    "::endgroup::",
    "",
    "::group::sub/b.test.ts:",
    "::error file=sub/b.test.ts,line=5,col=1,title=failed in helper.ts::boom",
    "(fail) c [60.17ms]",
    "",
    "::endgroup::",
    "",
    "::group::c.test.ts:",
    "\u001b[32m✓\u001b[0m colored pass [12.50ms]",
    "\u001b[31m✗\u001b[0m colored fail [7.50ms]",
    "",
    "::endgroup::",
  ].join("\n");
  expect(parseFileTimings("bun", "", stderr, ["a.test.ts", "sub/b.test.ts", "c.test.ts"])).toEqual({
    "a.test.ts": 31.51,
    "sub/b.test.ts": 60.17,
    "c.test.ts": 20,
  });
});

test("vitest: the file lines of the default reporter", () => {
  const stdout = [
    " RUN  v4.1.12 /repo",
    "",
    " ✓ test/sub/b.test.ts (1 test) 62ms",
    " ❯ test/a.test.ts (2 tests | 1 failed) 31ms",
    "   × fails 3ms",
    " ✓ |unit| test/slow.test.ts (4 tests) 1.20s",
    "",
    " Test Files  2 passed (2)",
    "   Duration  269ms (transform 16ms, setup 0ms, import 26ms, tests 94ms, environment 0ms)",
  ].join("\n");
  expect(
    parseFileTimings("vitest", stdout, "", ["test/a.test.ts", "test/sub/b.test.ts", "test/slow.test.ts"]),
  ).toEqual({ "test/sub/b.test.ts": 62, "test/a.test.ts": 31, "test/slow.test.ts": 1200 });
});

test("go: each package's result line, matched to its directory", () => {
  const stdout = [
    "=== RUN   TestA",
    "--- PASS: TestA (0.15s)",
    "PASS",
    "ok  \texample.com/m/pkg/a\t0.153s",
    "--- FAIL: TestB (0.00s)",
    "FAIL",
    "FAIL\texample.com/m/pkg/b\t0.012s",
    "ok  \texample.com/m\t0.002s",
    "ok  \texample.com/m/pkg/c\t(cached)",
  ].join("\n");
  expect(parseFileTimings("go-test", stdout, "", ["./pkg/a", "./pkg/b", "./", "./pkg/c"])).toEqual({
    "./pkg/a": 153,
    "./pkg/b": 12,
    "./": 2,
  });
});

test("runners without a per-file report give no timings", () => {
  expect(parseFileTimings("pytest", "3 passed in 0.12s", "", ["test_a.py"])).toEqual({});
  // bun in an agent's environment prints only the summary.
  expect(parseFileTimings("bun", "", " 3 pass\n 0 fail\nRan 3 tests across 2 files. [95.00ms]", ["a.test.ts"])).toEqual(
    {},
  );
});

test("bun and vitest shards ask for the full per-file report", async () => {
  const detector = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* RunnerDetector;
    }).pipe(Effect.provide(RunnerDetectorLive)),
  );
  const vitest = detector.buildShardCommand({ rootDir: "/x", runner: "vitest", files: ["a.test.ts"], shardIndex: 0, shardCount: 1 });
  expect(vitest.cmd).toContain("--reporter=default");
  const bun = detector.buildShardCommand({ rootDir: "/x", runner: "bun", files: ["a.test.ts"], shardIndex: 0, shardCount: 1 });
  // Bun hides passing tests when it thinks an agent reads its output; testfaf reads it.
  expect([bun.env.CLAUDECODE, bun.env.AGENT]).toEqual(["0", "0"]);
});

test("git URLs normalize to host/path, without scheme, user, credentials or .git", () => {
  expect(normalizeGitUrl("https://github.com/Owner/Repo.git")).toBe("github.com/Owner/Repo");
  expect(normalizeGitUrl("git@github.com:Owner/Repo.git")).toBe("github.com/Owner/Repo");
  expect(normalizeGitUrl("ssh://git@GitHub.com/Owner/Repo/")).toBe("github.com/Owner/Repo");
  expect(normalizeGitUrl("https://user:secret@github.com/Owner/Repo")).toBe("github.com/Owner/Repo");
  expect(normalizeGitUrl("file:///srv/git/repo.git")).toBe("/srv/git/repo");
  expect(normalizeGitUrl("/srv/git/repo.git/")).toBe("/srv/git/repo");
});

test("repoId: the explicit repo, else the normalized gitUrl, else the upload name", () => {
  expect(repoIdFor({ repo: " acme/app ", gitUrl: "https://github.com/a/b.git", name: "n" })).toBe("acme/app");
  expect(repoIdFor({ repo: "", gitUrl: "https://github.com/a/b.git", name: "n" })).toBe("github.com/a/b");
  expect(repoIdFor({ name: "my-project" })).toBe("my-project");
});
