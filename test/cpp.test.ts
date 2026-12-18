import { afterEach, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const tempDir = () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-cpp-"));
  cleanups.push(() => Fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(root, path)), { recursive: true });
    Fs.writeFileSync(Path.join(root, path), content);
  }
};
const start = () => {
  const web = makeWebHandler({ dataDir: tempDir(), maxConcurrency: 4 });
  cleanups.push(() => web.dispose());
  return async (path: string, body: unknown) =>
    (await (
      await web.handler(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    ).json()) as any;
};
const cmake = (rest: string) => `cmake_minimum_required(VERSION 3.16)\nproject(x CXX)\nenable_testing()\n${rest}\n`;

/** Answers like a GoogleTest program with one test named `name`, without the library. */
const fakeGtest = (name: string) => `#include <cstdio>
#include <string>
int value();
int main(int argc, char** argv) {
  for (int i = 1; i < argc; i++) {
    std::string a = argv[i];
    if (a == "--help") { puts("--gtest_filter=PATTERN"); return 0; }
    if (a.rfind("--gtest_filter=", 0) == 0 && a.find("*") == std::string::npos) return 0;
    if (a.rfind("--gtest_filter=", 0) == 0 && a != "--gtest_filter=*" && a != "--gtest_filter=*${name}*") return 0;
    if (a == "--gtest_list_tests") { puts("Suite.\\n  ${name}"); return 0; }
  }
  if (value() == 1) { puts("[  PASSED  ] 1 test."); return 0; }
  puts("[  PASSED  ] 0 tests.\\n[  FAILED  ] 1 test, listed below:");
  return 1;
}
`;

describe("C++", () => {
  test("GoogleTest programs are rebuilt after an edit, and every one of them runs", async () => {
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "gtest",
      files: {
        "CMakeLists.txt": cmake("add_executable(a_test a_test.cpp v.cpp)\nadd_executable(b_test b_test.cpp v.cpp)\nadd_executable(tool tool.cpp)"),
        "a_test.cpp": fakeGtest("a_test"),
        "b_test.cpp": fakeGtest("b_test"),
        "tool.cpp": "int main() { return 1; }",
        "v.cpp": "int value() { return 1; }",
      },
    });
    const run = async (more = {}) => {
      const r = await post("/v0/run_test", { workspaceId, ...more });
      return [r.ok, r.passed, r.failed];
    };
    expect(await run()).toEqual([true, 2, 0]);
    expect(await run({ mode: "files", files: ["b_test.cpp"] })).toEqual([true, 1, 0]);
    expect((await run({ mode: "files", files: ["missing_test.cpp"] }))[0]).toBe(false);
    await post("/v0/modify_test", { workspaceId, files: { "v.cpp": "int value() { return 2; }" } });
    expect(await run()).toEqual([false, 0, 2]);
  }, 30_000);

  test("a GoogleTest program that dies before it lists its tests fails the run", async () => {
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "gtest",
      files: {
        "CMakeLists.txt": cmake("add_executable(a_test a_test.cpp v.cpp)\nadd_executable(b_test b_test.cpp v.cpp)"),
        "a_test.cpp": fakeGtest("a_test"),
        "b_test.cpp": `#include <cstdlib>\nstatic int boom = (std::abort(), 0);\n${fakeGtest("b_test")}`,
        "v.cpp": "int value() { return 1; }",
      },
    });
    const r = await post("/v0/run_test", { workspaceId });
    expect(r.ok).toBe(false);
    expect(r.shards[0].stderr).toContain("b_test stopped before it could list its tests");
  }, 30_000);

  test("a pass of some ctest tests is not reused for a run of all of them", async () => {
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "ctest",
      files: {
        "CMakeLists.txt": cmake(
          "add_executable(a_test a_test.cpp)\nadd_test(NAME a_test COMMAND a_test)\nadd_executable(check check.cpp)\nadd_test(NAME check COMMAND check)",
        ),
        "a_test.cpp": "int main() { return 0; }",
        // Registered with ctest, but not named like a test file.
        "check.cpp": "int main() { return 1; }",
      },
    });
    expect((await post("/v0/run_test", { workspaceId, mode: "files", files: ["a_test.cpp"] })).ok).toBe(true);
    const all = await post("/v0/run_test", { workspaceId });
    expect([all.ok, all.passed, all.failed]).toEqual([false, 1, 1]);
  }, 30_000);

  test("a CMake project without files named like tests is still built and tested", async () => {
    const post = start();
    const run = async (files: Record<string, string>) => {
      const { workspaceId } = await post("/v0/upload_test", { files, runner: "ctest" });
      return post("/v0/run_test", { workspaceId });
    };
    const broken = await run({ "CMakeLists.txt": cmake("add_executable(app main.cpp)"), "main.cpp": "int main() {" });
    expect(broken.ok).toBe(false);
    expect(broken.shards[0].stderr).toContain("does not build");
    const fine = await run({
      "CMakeLists.txt": cmake("add_executable(app main.cpp)\nadd_test(NAME app COMMAND app)"),
      "main.cpp": "int main() { return 0; }",
    });
    expect([fine.ok, fine.passed]).toEqual([true, 1]);
  }, 30_000);

  test("a project that cannot be built says why", async () => {
    const post = start();
    const said = async (files: Record<string, string>, runner: string) => {
      const { workspaceId } = await post("/v0/upload_test", { files, runner });
      const r = await post("/v0/run_test", { workspaceId });
      expect(r.ok).toBe(false);
      return r.shards[0].stderr as string;
    };
    expect(await said({ "a_test.cpp": "int main() {}" }, "gtest")).toContain("need a CMakeLists.txt");
    expect(
      await said({ "CMakeLists.txt": cmake("add_executable(a_test a_test.cpp)"), "a_test.cpp": "int main() {" }, "ctest"),
    ).toContain("does not build");
    expect(
      await said({ "CMakeLists.txt": cmake("add_executable(a_test a_test.cpp)"), "a_test.cpp": "int main() {}" }, "ctest"),
    ).toContain("No tests were found");
  }, 30_000);

  test("settings from the user's own build folder are kept, and that folder is not touched", async () => {
    const root = tempDir();
    write(root, {
      "CMakeLists.txt": cmake(
        `option(STRICT "" OFF)\nadd_executable(a_test a_test.cpp)\ntarget_compile_definitions(a_test PRIVATE STRICT=$<BOOL:\${STRICT}>)\nadd_test(NAME a_test COMMAND a_test)`,
      ),
      "a_test.cpp": "int main() { return STRICT; }",
    });
    Bun.spawnSync(["cmake", "-B", "build", "-DSTRICT=ON"], { cwd: root });
    const before = Fs.readdirSync(Path.join(root, "build")).sort();
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", { sourceDir: root });
    expect((await post("/v0/run_test", { workspaceId })).ok).toBe(false);
    expect(Fs.readdirSync(Path.join(root, "build")).sort()).toEqual(before);
  }, 30_000);

  test("a timeout also stops the programs a test started", async () => {
    const post = start();
    const { workspaceId } = await post("/v0/upload_test", {
      runner: "gtest",
      files: {
        "CMakeLists.txt": cmake("add_executable(a_test a_test.cpp v.cpp)"),
        "a_test.cpp": fakeGtest("a_test"),
        "v.cpp": "#include <unistd.h>\nint value() { sleep(60); return 1; }",
      },
    });
    const startedAt = performance.now();
    const r = await post("/v0/run_test", { workspaceId, timeoutMs: 4000 });
    expect(r.ok).toBe(false);
    expect(r.shards[0].stderr).toContain("timed out");
    expect(performance.now() - startedAt).toBeLessThan(10_000);
  }, 30_000);
});
