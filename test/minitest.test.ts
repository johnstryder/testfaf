import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";

const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const dirs: Array<string> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) Fs.rmSync(d, { recursive: true, force: true });
});

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-minitest-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), text);
  }
  return dir;
};
const detect = (files: Record<string, string>) => Effect.runSync(detector.detect(project(files)));
const command = (files: Record<string, string>, shard: ReadonlyArray<string>, filter?: string) =>
  detector.buildShardCommand({
    rootDir: project(files),
    runner: "minitest",
    files: shard,
    ...(filter !== undefined ? { filter } : {}),
    shardIndex: 0,
    shardCount: 1,
  });

describe("minitest detection", () => {
  test("a gem: both file name styles, sharded, without the helper", () => {
    const r = detect({ Gemfile: "", "test/a_test.rb": "", "test/sub/test_b.rb": "", "test/test_helper.rb": "", "lib/speed_test.rb": "" });
    expect(r.kind).toBe("minitest");
    expect(r.testFiles).toEqual(["test/a_test.rb", "test/sub/test_b.rb"]);
    expect(r.supportsSharding).toBe(true);
  });

  test("a Rails app: one shard, without system tests, the dummy app or test_*.rb", () => {
    const r = detect({
      "config/application.rb": "",
      "test/models/user_test.rb": "",
      "test/system/login_test.rb": "",
      "test/dummy/test/x_test.rb": "",
      "test/support/test_server.rb": "",
    });
    expect(r.kind).toBe("minitest");
    expect(r.testFiles).toEqual(["test/models/user_test.rb"]);
    expect(r.supportsSharding).toBe(false);
  });

  test("a Rails app with only system tests selects none by default, and is still not sharded", () => {
    const r = detect({ "config/application.rb": "", "test/system/login_test.rb": "" });
    expect([r.kind, r.testFiles, r.supportsSharding]).toEqual(["minitest", [], false]);
  });

  test("a repo with RSpec too: two suites that share no file", () => {
    const r = detect({ ".rspec": "", "spec/a_spec.rb": "", "spec/b_spec.rb": "", "spec/spec_helper.rb": "", "test/a_test.rb": "" });
    expect(r.suites.map((s) => [s.kind, s.testFiles])).toEqual([
      ["rspec", ["spec/a_spec.rb", "spec/b_spec.rb"]],
      ["minitest", ["test/a_test.rb"]],
    ]);
  });
});

describe("minitest commands", () => {
  test("Rails goes through bin/rails", () => {
    const { cmd, env } = command({ "bin/rails": "", Gemfile: "" }, ["test/a_test.rb"], "adds two");
    expect(cmd).toEqual(["ruby", "bin/rails", "test", "test/a_test.rb", "--name=/adds[ _]two/"]);
    expect(env).toMatchObject({ RAILS_ENV: "test", DISABLE_SPRING: "1" });
  });

  test("anything else loads its files with ruby, through bundler only when there is a Gemfile", () => {
    const plain = command({}, ["test/a_test.rb", "test/b_test.rb"], "/adds|subs/").cmd;
    expect(plain.slice(0, 4)).toEqual(["ruby", "-Ilib", "-Itest", "-e"]);
    expect(plain.slice(5)).toEqual(["2", "test/a_test.rb", "test/b_test.rb", "--name=/adds|subs/"]);
    expect(command({ Gemfile: "" }, ["test/a_test.rb"]).cmd.slice(0, 3)).toEqual(["bundle", "exec", "ruby"]);
    expect(command({ Rakefile: "Minitest::TestTask.create\n" }, ["test/a_test.rb"]).cmd).toContain("-rminitest/autorun");
  });
});

describe("minitest output", () => {
  const parse = (out: string, exitCode: number) => detector.parseOutput("minitest", out, "", exitCode);

  test("counts failures and errors as failed, from the last summary", () => {
    const own = "1 runs, 1 assertions, 0 failures, 0 errors, 0 skips\n";
    expect(parse(`${own}\n9 runs, 7 assertions, 1 failures, 2 errors, 1 skips\n`, 1)).toEqual({ passed: 5, failed: 3, skipped: 1 });
  });

  test("test-unit", () => {
    const line = "6 tests, 5 assertions, 1 failures, 0 errors, 1 pendings, 1 omissions, 0 notifications";
    expect(parse(line, 1)).toEqual({ passed: 3, failed: 1, skipped: 2 });
  });

  test("no summary: nothing passed, whatever the exit code", () => {
    expect(parse("", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
    expect(parse("test/a_test.rb:1:in '<top (required)>': boom (RuntimeError)", 1)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  test("a filter that matches nothing exits 1 but is not a failure", () => {
    const none = "Nothing ran for filter: /x/\n\n0 runs, 0 assertions, 0 failures, 0 errors, 0 skips\n";
    expect(matchedNoTests("minitest", none, 1)).toBe(true);
    expect(matchedNoTests("minitest", "Nothing ran for filter: /x/\n2 runs, 2 assertions, 1 failures, 0 errors, 0 skips", 1)).toBe(false);
  });
});
