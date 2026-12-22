import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";
import { extractJunit, parseJunit } from "../src/services/test-report.ts";

const dirs: Array<string> = [];
afterAll(() => dirs.forEach((d) => Fs.rmSync(d, { recursive: true, force: true })));

const project = (files: Record<string, string>): string => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-maestro-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, rel)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, rel), text);
  }
  return dir;
};

const detector = Effect.runSync(RunnerDetector.pipe(Effect.provide(RunnerDetectorLive)));
const suiteOf = (files: Record<string, string>) =>
  Effect.runSync(detector.detect(project(files))).suites.find((s) => s.kind === "maestro");

const web = (extra = "") => `url: http://localhost:3000\n${extra}---\n- launchApp\n`;
const mobile = "appId: com.example.app\n---\n- launchApp\n";

describe("maestro", () => {
  test("finds the web flows at the top of .maestro, and says which flows it leaves out", () => {
    const suite = suiteOf({
      ".maestro/login.yaml": web(),
      ".maestro/cart.yml": `# the cart\n---\n${web()}`,
      ".maestro/phone.yaml": mobile,
      ".maestro/shared/sign-in.yaml": web(),
      ".maestro/notes.yaml": "url: http://localhost:3000\n",
      "apps/shop/.maestro/pay.yaml": web(),
      "deploy/service.yaml": web(),
    });
    expect(suite?.testFiles).toEqual([".maestro/cart.yml", ".maestro/login.yaml", "apps/shop/.maestro/pay.yaml"]);
    expect(suite?.supportsSharding).toBe(true);
    expect(suite?.reason).toContain("1 mobile flow(s) need a device");
  });

  test("is not detected when every flow needs a device", () => {
    expect(suiteOf({ ".maestro/phone.yaml": mobile })).toBeUndefined();
  });

  test("follows the patterns and tags of config.yaml", () => {
    const files = {
      ".maestro/top.yaml": web(),
      ".maestro/a/one.yaml": web("tags: [smoke]\n"),
      ".maestro/a/b/two.yaml": web("tags:\n  - smoke\n  - slow\n"),
      ".maestro/a/helper.yaml": web("tags: smoke\n"),
    };
    const picked = (config: string) => suiteOf({ ...files, ".maestro/config.yaml": config })?.testFiles;
    expect(picked('flows: "**"\n')).toHaveLength(4);
    expect(picked('flows:\n  - "a/*"\n')).toEqual([".maestro/a/helper.yaml", ".maestro/a/one.yaml"]);
    // A Java glob: "**/" does not match the top folder.
    expect(picked('flows: ["**/*.yaml", "!a/helper.yaml"]\n')).toEqual([".maestro/a/b/two.yaml", ".maestro/a/one.yaml"]);
    expect(picked('flows: ["**"]\nincludeTags: [smoke]\nexcludeTags: [slow]\n')).toEqual([
      ".maestro/a/helper.yaml",
      ".maestro/a/one.yaml",
    ]);
  });

  test("keeps a flow whose header an edit broke, so it can fail", () => {
    expect(suiteOf({ ".maestro/a.yaml": 'url: http://localhost\nname: "open\n---\n- launchApp\n' })?.testFiles).toEqual([
      ".maestro/a.yaml",
    ]);
  });

  test("runs ordered flows in one shard, with the config that orders them", () => {
    const files = {
      ".maestro/config.yaml": "executionOrder:\n  flowsOrder: [b, a]\n",
      ".maestro/a.yaml": web(),
      ".maestro/b.yaml": web(),
    };
    expect(suiteOf(files)?.supportsSharding).toBe(false);
    const { cmd } = detector.buildShardCommand({
      rootDir: project(files),
      runner: "maestro",
      files: [".maestro/a.yaml", ".maestro/b.yaml"],
      shardIndex: 0,
      shardCount: 1,
    });
    expect(cmd.slice(4)).toEqual(["--config", ".maestro/config.yaml", ".maestro/a.yaml", ".maestro/b.yaml"]);
  });

  test("filters by flow name, and a shard without a match is not a failure", () => {
    const rootDir = project({ ".maestro/a.yaml": web("name: Pay by card\n"), ".maestro/b.yaml": web() });
    const run = (filter: string) =>
      detector.buildShardCommand({
        rootDir,
        runner: "maestro",
        files: [".maestro/a.yaml", ".maestro/b.yaml"],
        filter,
        shardIndex: 0,
        shardCount: 1,
      }).cmd;
    expect(run("card").slice(4)).toEqual([".maestro/a.yaml"]);
    const none = Bun.spawnSync([...run("nothing")]);
    expect(matchedNoTests("maestro", none.stderr.toString(), none.exitCode)).toBe(true);
    expect(matchedNoTests("maestro", "[Failed] Pay by card (3s)", 1)).toBe(false);
  });

  // Printed by Maestro 2.14.0.
  test("reads counts and per-test results", () => {
    const stdout = `
Waiting for flows to complete...
[Failed] bad (18s) (Assertion is false: "Sold out" is visible)
[Passed] ok (3s)

1/2 Flow Failed

<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="Test Suite" tests="2" failures="1" time="21.1" timestamp="2026-12-22T10:44:12">
    <testcase id="bad" name="bad" classname="bad" file=".maestro/bad.yaml" time="18.0" timestamp="2026-12-22T10:44:12" status="ERROR">
      <failure>Assertion is false: "Sold out" is visible</failure>
    </testcase>
    <testcase id="ok" name="ok" classname="ok" file=".maestro/ok.yaml" time="3.1" timestamp="2026-12-22T10:44:30" status="SUCCESS"/>
  </testsuite>
</testsuites>
`;
    const { xml, rest } = extractJunit(stdout);
    expect(detector.parseOutput("maestro", rest, "", 1)).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(parseJunit(xml!)?.map((t) => [t.id, t.status, t.message])).toEqual([
      [".maestro/bad.yaml::bad", "failed", 'Assertion is false: "Sold out" is visible'],
      [".maestro/ok.yaml::ok", "passed", undefined],
    ]);
    // Nothing ran: the YAML does not parse, or the browser did not start.
    expect(detector.parseOutput("maestro", "", "Parsing Failed at .maestro/x.yaml:2:5", 1)).toEqual({
      passed: 0,
      failed: 1,
      skipped: 0,
    });
  });
});
