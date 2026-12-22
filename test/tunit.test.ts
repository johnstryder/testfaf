import { afterEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { matchedNoTests, RunnerDetector, RunnerDetectorLive, type RunnerDetectorService } from "../src/services/detector.ts";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) Fs.rmSync(dir, { recursive: true, force: true });
});
const project = (files: Record<string, string>) => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-tunit-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, path), content);
  }
  return dir;
};
const use = <A>(f: (d: RunnerDetectorService) => A): A =>
  Effect.runSync(Effect.map(RunnerDetector, f).pipe(Effect.provide(RunnerDetectorLive)));
const suitesOf = (files: Record<string, string>) => {
  const dir = project(files);
  return Effect.runSync(use((d) => d.detect(dir))).suites.map((s) => [s.kind, s.supportsSharding, s.testFiles]);
};
const command = (rootDir: string, opts: { files?: Array<string>; filter?: string } = {}) =>
  use((d) =>
    d.buildShardCommand({
      rootDir,
      runner: "tunit",
      files: opts.files ?? [],
      allFiles: opts.files === undefined,
      ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
      shardIndex: 0,
      shardCount: 1,
      jobs: 3,
    }),
  ).cmd;
/** What follows the script: jobs, filter, then a project and its build folder, again and again. */
const args = (...a: Parameters<typeof command>) => command(...a).slice(4);

const TUNIT = `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="TUnit" Version="1.95.10" /></ItemGroup></Project>`;
const XUNIT = `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.2" /></ItemGroup></Project>`;
const TEST = "public class A { [Test] public void Works() {} }";

describe("TUnit detection", () => {
  test("finds tests by their attribute, whatever the file is called", () => {
    expect(
      suitesOf({
        "App/App.csproj": "<Project />",
        "App/Test.cs": "class Test {}",
        "T/T.csproj": TUNIT,
        "T/Orders.cs": TEST,
        "T/Derived.cs": "[InheritsTests] public class B : A {}",
        "T/Mixed.cs": `class C { [Category("x"), Test] void X() {} }`,
        "T/HelperTests.cs": "class Helper { [TestData] int x; }",
      }),
    ).toEqual([["tunit", false, ["T/Derived.cs", "T/Mixed.cs", "T/Orders.cs"]]]);
  });

  test("other .NET projects stay with dotnet-test, with no file in both suites", () => {
    expect(
      suitesOf({ "All.sln": "", "X/X.csproj": XUNIT, "X/CartTests.cs": "class CartTests { [Fact] public void Ok() {} }", "T/T.csproj": TUNIT, "T/ATests.cs": TEST }),
    ).toEqual([
      ["tunit", false, ["T/ATests.cs"]],
      ["dotnet-test", true, ["X/CartTests.cs"]],
    ]);
    for (const csproj of [XUNIT, `<!-- ${TUNIT} -->`, TUNIT.replace("TUnit", "TUnit.Core")]) {
      expect(suitesOf({ "X.csproj": csproj, "CartTests.cs": TEST })).toEqual([["dotnet-test", true, ["CartTests.cs"]]]);
    }
  });

  test("in a mixed solution, dotnet test runs only the projects of the shard's files", () => {
    const build = (files: Array<string>, extra: Record<string, string>) =>
      use((d) =>
        d.buildShardCommand({
          rootDir: project({ "All.sln": "", "X/X.csproj": XUNIT, "Y/Y.csproj": XUNIT, ...extra }),
          runner: "dotnet-test",
          files,
          shardIndex: 0,
          shardCount: 1,
        }),
      ).cmd;
    const mixed = { "T/T.csproj": TUNIT, "T/ATests.cs": TEST };
    const base = ["dotnet", "test", "--nologo", "--filter"];
    expect(build(["X/CartTests.cs"], mixed)).toEqual([...base, "FullyQualifiedName~CartTests", "X/X.csproj"]);
    expect(build(["X/CartTests.cs"], {})).toEqual([...base, "FullyQualifiedName~CartTests"]);

    const cmd = build(["X/CartTests.cs", "Y/PayTests.cs"], mixed);
    // The real loop, around a command that prints its project and fails on the first one.
    const { exitCode, stdout } = Bun.spawnSync([...cmd.slice(0, 5), "sh", "-c", 'echo "$0"; [ "$0" != X/X.csproj ]']);
    expect([exitCode, stdout.toString()]).toEqual([1, "X/X.csproj\nY/Y.csproj\n"]);
  });

  test("a reference in Directory.Build.props counts for the projects below that have tests", () => {
    const dir = project({
      "tests/Directory.Build.props": TUNIT,
      "tests/T/T.csproj": "<Project />",
      "tests/T/A.cs": TEST,
      "tests/Lib/Lib.csproj": "<Project />",
      "tests/Lib/Lib.cs": "class Lib {}",
    });
    expect(args(dir).slice(2)).toEqual(["tests/T/T.csproj", "dotnet"]);
  });
});

describe("TUnit command", () => {
  test("a full run has no filter; picked files run by class, nested ones too", () => {
    const dir = project({
      "a/T.csproj": TUNIT,
      "b/T.csproj": TUNIT,
      "a/A.cs": "// class Old\npublic record class A<T> { public class Inner { [Test] void X() {} } }",
      "a/Empty.cs": "// nothing",
    });
    expect(args(dir)).toEqual(["3", "", "a/T.csproj", "dotnet", "b/T.csproj", "dotnet-1"]);
    expect(args(dir, { files: ["a/A.cs"] })[1]).toBe("/*/*/(A)|(A+*)|(Inner)|(Inner+*)/*");
    expect(args(dir, { files: ["a/A.cs"], filter: "Adds" })[1]).toBe("/*/*/(A)|(A+*)|(Inner)|(Inner+*)/*Adds*");
    expect(args(dir, { files: ["a/Empty.cs"] })[1]).toContain("testfaf-no-such-class");
  });

  test("a name filter is taken literally; a path filter is passed on", () => {
    const dir = project({ "T.csproj": TUNIT });
    expect(args(dir, { filter: "Adds(1)" })[1]).toBe("/*/*/*/*Adds\\(1\\)*");
    expect(args(dir, { filter: "/*/*/*/*[Category=Fast]" })[1]).toBe("/*/*/*/*[Category=Fast]");
  });

  /** Runs the real script with a `dotnet` whose programs exit with the code in their project file. */
  const run = (projects: Record<string, string>) => {
    const dir = project({
      ...Object.fromEntries(Object.entries(projects).map(([k, v]) => [k, `${TUNIT}<!--${v}-->`])),
      "fake/dotnet": `#!/bin/sh
case "$1" in
  build) grep -q broken "$2" && { echo "error CS1002: ; expected"; exit 1; }
    mkdir -p "$4"; sed 's/.*<!--//; s/-->.*//' "$2" > "$4/$(basename "$2").dll" ;;
  msbuild) case "$*" in *TargetPath*) echo "\${3#-p:ArtifactsPath=}/$(basename "$2").dll" ;; esac ;;
  exec) exit "$(cat "$2")" ;;
esac
`,
    });
    Fs.chmodSync(Path.join(dir, "fake/dotnet"), 0o755);
    const { exitCode, stderr } = Bun.spawnSync([...command(dir)], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}/fake:${process.env.PATH}` },
    });
    return { exitCode, stderr: stderr.toString() };
  };

  test("the run fails when any project fails, and is empty only when all are", () => {
    expect(run({ "a/A.csproj": "0", "b/B.csproj": "0" }).exitCode).toBe(0);
    expect(run({ "a/A.csproj": "2", "b/B.csproj": "0" }).exitCode).toBe(2);
    expect(run({ "a/A.csproj": "8", "b/B.csproj": "0" }).exitCode).toBe(0);
    expect(run({ "a/A.csproj": "8", "b/B.csproj": "2" }).exitCode).toBe(2);
    expect(run({ "a/A.csproj": "8", "b/B.csproj": "8" }).exitCode).toBe(8);
  });

  test("a project that does not build fails the run and shows the compiler's error", () => {
    const { exitCode, stderr } = run({ "a/A.csproj": "broken" });
    expect(exitCode).toBe(2);
    expect(stderr).toContain("error CS1002");
  });
});

describe("TUnit output", () => {
  const summary = (failed: number, succeeded: number, skipped: number) =>
    `Test run summary: ${failed ? "Failed" : "Passed"}! - /p/T.dll (net10.0|x64)\n  total: ${failed + succeeded + skipped}\n  failed: ${failed}\n  succeeded: ${succeeded}\n  skipped: ${skipped}\n  duration: 244ms\n`;
  const parse = (stdout: string, exitCode: number) => use((d) => d.parseOutput("tunit", stdout, "", exitCode));

  test("adds up the projects, and takes nothing from what tests print", () => {
    expect(parse(`failed: 9\n${summary(0, 7, 1)}\n${summary(2, 3, 0)}`, 2)).toEqual({ passed: 10, failed: 2, skipped: 1 });
    expect(parse("5 passed", 0)).toEqual({ passed: 0, failed: 0, skipped: 0 });
    expect(parse("", 2)).toEqual({ passed: 0, failed: 1, skipped: 0 });
  });

  test("exit code 8 means that no test ran", () => {
    expect(matchedNoTests("tunit", "", 8)).toBe(true);
    expect(matchedNoTests("tunit", "", 2)).toBe(false);
  });
});
