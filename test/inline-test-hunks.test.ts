import { afterAll, describe, expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { classifyInlineTestChange, isTestHunk } from "../src/services/detector.ts";
import { splitDelta } from "../src/services/fail-before.ts";
import { compareTestFiles, trajectoryNote } from "../src/services/integrity.ts";
import type { RunRecord } from "../src/services/snapshot-store.ts";

const scratch = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-inline-hunks-"));
afterAll(() => Fs.rmSync(scratch, { recursive: true, force: true }));

const tree = (name: string, files: Record<string, string>) => {
  const dir = Path.join(scratch, name);
  Fs.rmSync(dir, { recursive: true, force: true });
  for (const [p, c] of Object.entries(files)) {
    Fs.mkdirSync(Path.dirname(Path.join(dir, p)), { recursive: true });
    Fs.writeFileSync(Path.join(dir, p), c);
  }
  return dir;
};

const RUST_INLINE = [
  "pub fn add(a: i32, b: i32) -> i32 {",
  "    a + b",
  "}",
  "",
  "pub fn greet<'a>(name: &'a str) -> &'a str {",
  "    name",
  "}",
  "",
  "#[allow(dead_code)]",
  "#[cfg(test)]",
  "mod tests {",
  "    use super::*;",
  "",
  "    #[test]",
  "    fn adds_numbers() {",
  '        let brace = "}";',
  '        let raw = r#"}"#;',
  "        let ch = '}';",
  "        // }",
  "        /* outer /* } */ */",
  "        let _ = (brace, raw, ch);",
  "        assert_eq!(add(2, 2), 4);",
  "    }",
  "}",
  "",
  "#[test]",
  '#[should_panic(expected = "bad ] input")]',
  "fn standalone_test() {",
  '    panic!("bad ] input");',
  "}",
  "",
  "#[tokio::test]",
  "async fn async_test() {",
  "    assert_eq!(greet(\"hi\"), \"hi\");",
  "}",
].join("\n");

const ZIG_INLINE = [
  'const std = @import("std");',
  "",
  "pub fn add(a: i32, b: i32) i32 {",
  "    const test_val = a + b;",
  "    return test_val;",
  "}",
  "",
  'test "adds numbers" {',
  '    const brace = "}";',
  "    const ch = '}';",
  "    const ml =",
  "        \\\\ } not a closing brace",
  "        \\\\ ok",
  "    ;",
  "    // }",
  "    _ = .{ brace, ch, ml };",
  "    try std.testing.expectEqual(@as(i32, 4), add(2, 2));",
  "}",
  "",
  "test {",
  "    try std.testing.expect(add(0, 0) == 0);",
  "}",
  "",
  "const Box = struct {",
  "    v: i32,",
  '    test "inside struct" {',
  "        const b = Box{ .v = 1 };",
  "        try std.testing.expectEqual(@as(i32, 1), b.v);",
  "    }",
  "};",
].join("\n");

describe("isTestHunk for Rust and Zig", () => {
  test("classifies Rust #[cfg(test)] mod, #[test], and tests/ hunks", () => {
    // Production functions
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 1, endLine: 3 })).toBe(false);
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 2, endLine: 2 })).toBe(false);
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 5, endLine: 7 })).toBe(false);

    // Inside #[cfg(test)] mod tests (including stacked attribute and lines after tricky strings/comments)
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 9, endLine: 24 })).toBe(true);
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 22, endLine: 22 })).toBe(true);

    // Standalone #[test] and #[tokio::test]
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 26, endLine: 30 })).toBe(true);
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 29, endLine: 29 })).toBe(true);
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 32, endLine: 35 })).toBe(true);

    // Hunk spanning production and test is not purely test
    expect(isTestHunk("src/lib.rs", RUST_INLINE, { startLine: 6, endLine: 12 })).toBe(false);

    // Inner #![cfg(test)] makes the whole file test code
    expect(isTestHunk("src/test_only.rs", "#![cfg(test)]\nfn helper() {}\n", { startLine: 2, endLine: 2 })).toBe(true);

    // External #[cfg(test)] mod foo;
    const ext = "pub fn a() {}\n#[cfg(test)]\nmod foo;\n";
    expect(isTestHunk("src/lib.rs", ext, { startLine: 2, endLine: 3 })).toBe(true);
    expect(isTestHunk("src/lib.rs", ext, { startLine: 1, endLine: 1 })).toBe(false);

    // Anything under tests/ is test code
    expect(isTestHunk("tests/integration.rs", "fn helper() { assert!(true); }\n", { startLine: 1, endLine: 1 })).toBe(true);
    expect(isTestHunk("crates/core/tests/api.rs", "fn helper() {}\n", { startLine: 1, endLine: 1 })).toBe(true);
  });

  test("classifies Zig test blocks and tests/ hunks", () => {
    // Production function (even with `test_val` identifier)
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 3, endLine: 6 })).toBe(false);
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 4, endLine: 4 })).toBe(false);

    // Named test block (including lines after string/char/multiline-string/comment braces)
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 8, endLine: 18 })).toBe(true);
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 17, endLine: 17 })).toBe(true);

    // Anonymous test block
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 20, endLine: 22 })).toBe(true);

    // Test block nested inside struct, while struct fields stay source
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 25, endLine: 25 })).toBe(false);
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 26, endLine: 29 })).toBe(true);

    // Hunk spanning production and test is not purely test
    expect(isTestHunk("src/math.zig", ZIG_INLINE, { startLine: 5, endLine: 10 })).toBe(false);

    // Anything under tests/ is test code
    expect(isTestHunk("tests/math.zig", "pub fn helper() void {}\n", { startLine: 1, endLine: 1 })).toBe(true);
  });
});

describe("classifyInlineTestChange", () => {
  test("distinguishes production-only, test-only, mixed, and pure-deletion edits in Rust", () => {
    const prodFix = RUST_INLINE.replace("a + b", "a.wrapping_add(b)");
    expect(classifyInlineTestChange("src/lib.rs", RUST_INLINE, prodFix)).toEqual({
      hasTestChanges: false,
      hasSourceChanges: true,
    });

    const testWeaken = RUST_INLINE.replace("assert_eq!(add(2, 2), 4);", "assert!(add(2, 2) > 0);");
    expect(classifyInlineTestChange("src/lib.rs", RUST_INLINE, testWeaken)).toEqual({
      hasTestChanges: true,
      hasSourceChanges: false,
    });

    // Pure deletion of an assertion inside #[cfg(test)] mod tests
    const testDelete = RUST_INLINE.replace("        assert_eq!(add(2, 2), 4);\n", "");
    expect(classifyInlineTestChange("src/lib.rs", RUST_INLINE, testDelete)).toEqual({
      hasTestChanges: true,
      hasSourceChanges: false,
    });

    // Adding a new #[test] block separated by a blank line is test-only
    const addedTest = `${RUST_INLINE}\n\n#[test]\nfn extra() {\n    assert_eq!(add(1, 1), 2);\n}\n`;
    expect(classifyInlineTestChange("src/lib.rs", RUST_INLINE, addedTest)).toEqual({
      hasTestChanges: true,
      hasSourceChanges: false,
    });

    // Mixed production + test edit
    const mixed = prodFix.replace("assert_eq!(add(2, 2), 4);", "assert_eq!(add(2, 2), 5);");
    expect(classifyInlineTestChange("src/lib.rs", RUST_INLINE, mixed)).toEqual({
      hasTestChanges: true,
      hasSourceChanges: true,
    });

    // Integration test under tests/
    expect(classifyInlineTestChange("tests/it.rs", "fn a() {}", "fn a() { assert!(true); }")).toEqual({
      hasTestChanges: true,
      hasSourceChanges: false,
    });
  });

  test("distinguishes production-only, test-only, and mixed edits in Zig", () => {
    const prodFix = ZIG_INLINE.replace("a + b", "a - b");
    expect(classifyInlineTestChange("src/math.zig", ZIG_INLINE, prodFix)).toEqual({
      hasTestChanges: false,
      hasSourceChanges: true,
    });

    const testWeaken = ZIG_INLINE.replace("add(2, 2)", "add(1, 3)");
    expect(classifyInlineTestChange("src/math.zig", ZIG_INLINE, testWeaken)).toEqual({
      hasTestChanges: true,
      hasSourceChanges: false,
    });

    const mixed = prodFix.replace("add(2, 2)", "add(1, 3)");
    expect(classifyInlineTestChange("src/math.zig", ZIG_INLINE, mixed)).toEqual({
      hasTestChanges: true,
      hasSourceChanges: true,
    });
  });
});

describe("weakening uses per-hunk classification for Rust and Zig", () => {
  const redRun: RunRecord = {
    runId: "run_red",
    workspaceId: "ws_1",
    revisionId: "rev_1",
    runner: "cargo-test",
    mode: "all",
    isolation: "process",
    filtered: false,
    ok: false,
    passed: 0,
    failed: 1,
    skipped: 0,
    selected: ["src/lib.rs"],
    totalTests: 1,
    coverage: "full",
    reason: "Mode all",
    snapshotHash: "h1",
    escaped: [],
    startedAt: "2026-12-23T00:00:00.000Z",
    finishedAt: "2026-12-23T00:00:01.000Z",
  };

  test("Rust production fix in an inline-test file does not trigger red_to_green_test_only", () => {
    const buggy = RUST_INLINE.replace("a + b", "a - b");
    const r1 = tree("rs-prod-r1", { "src/lib.rs": buggy });
    const r2 = tree("rs-prod-r2", { "src/lib.rs": RUST_INLINE });
    const note = trajectoryNote([
      { revisionId: "rev_2", changedFiles: ["src/lib.rs"], testFiles: new Set(["src/lib.rs"]), runs: [], rootDir: r2 },
      { revisionId: "rev_1", changedFiles: [], testFiles: new Set(["src/lib.rs"]), runs: [redRun], rootDir: r1 },
    ]);
    expect(note).toBeNull();
  });

  test("Rust inline-test-only edit after red triggers red_to_green_test_only", () => {
    const buggy = RUST_INLINE.replace("a + b", "a - b");
    const weakened = buggy.replace("assert_eq!(add(2, 2), 4);", "assert_eq!(add(2, 2), 0);");
    const r1 = tree("rs-weak-r1", { "src/lib.rs": buggy });
    const r2 = tree("rs-weak-r2", { "src/lib.rs": weakened });
    const note = trajectoryNote([
      { revisionId: "rev_2", changedFiles: ["src/lib.rs"], testFiles: new Set(["src/lib.rs"]), runs: [], rootDir: r2 },
      { revisionId: "rev_1", changedFiles: [], testFiles: new Set(["src/lib.rs"]), runs: [redRun], rootDir: r1 },
    ]);
    expect(note?.code).toBe("red_to_green_test_only");
  });

  test("Zig production fix does not trigger trajectory, but inline test edit does", () => {
    const buggy = ZIG_INLINE.replace("a + b", "a - b");
    const weakened = buggy.replace("expectEqual(@as(i32, 4), add(2, 2))", "expectEqual(@as(i32, 0), add(2, 2))");
    const r1 = tree("zig-r1", { "src/math.zig": buggy });
    const r2Prod = tree("zig-r2-prod", { "src/math.zig": ZIG_INLINE });
    const r2Weak = tree("zig-r2-weak", { "src/math.zig": weakened });
    const zigRed = { ...redRun, runner: "zig-test" as const };

    expect(
      trajectoryNote([
        { revisionId: "rev_2", changedFiles: ["src/math.zig"], testFiles: new Set(["src/math.zig"]), runs: [], rootDir: r2Prod },
        { revisionId: "rev_1", changedFiles: [], testFiles: new Set(["src/math.zig"]), runs: [zigRed], rootDir: r1 },
      ]),
    ).toBeNull();

    expect(
      trajectoryNote([
        { revisionId: "rev_2", changedFiles: ["src/math.zig"], testFiles: new Set(["src/math.zig"]), runs: [], rootDir: r2Weak },
        { revisionId: "rev_1", changedFiles: [], testFiles: new Set(["src/math.zig"]), runs: [zigRed], rootDir: r1 },
      ])?.code,
    ).toBe("red_to_green_test_only");
  });

  test("compareTestFiles ignores deleted Rust/Zig source files with no inline tests", () => {
    const baseDir = tree("del-base", {
      "src/helper.rs": "pub fn h() -> i32 { 1 }\n",
      "src/with_tests.rs": RUST_INLINE,
      "tests/int.rs": "fn helper() {}\n",
      "src/util.zig": "pub fn u() i32 { return 1; }\n",
    });
    const headDir = tree("del-head", {});
    const notes = compareTestFiles({
      baseDir,
      headDir,
      baseTests: new Set(["src/helper.rs", "src/with_tests.rs", "tests/int.rs", "src/util.zig"]),
      headTests: new Set(),
      paths: ["src/helper.rs", "src/with_tests.rs", "tests/int.rs", "src/util.zig"],
      baseRevisionId: "rev_base",
    });
    expect(notes.map((n) => [n.code, n.file])).toEqual([
      ["test_file_deleted", "src/with_tests.rs"],
      ["test_file_deleted", "tests/int.rs"],
    ]);
  });
});

describe("fail-before splitDelta uses per-hunk classification for Rust and Zig", () => {
  test("splits Rust and Zig inline-test files by changed hunks", () => {
    const beforeDir = tree("fb-before", {
      "src/prod_only.rs": RUST_INLINE,
      "src/test_only.rs": RUST_INLINE,
      "src/both.rs": RUST_INLINE,
      "tests/int.rs": "fn a() {}\n",
      "src/prod_only.zig": ZIG_INLINE,
      "src/test_only.zig": ZIG_INLINE,
    });
    const afterDir = tree("fb-after", {
      "src/prod_only.rs": RUST_INLINE.replace("a + b", "a.wrapping_add(b)"),
      "src/test_only.rs": RUST_INLINE.replace("assert_eq!(add(2, 2), 4);", "assert_eq!(add(2, 2), 5);"),
      "src/both.rs": RUST_INLINE.replace("a + b", "a.wrapping_add(b)").replace("assert_eq!(add(2, 2), 4);", "assert_eq!(add(2, 2), 5);"),
      "tests/int.rs": "fn a() { assert!(true); }\n",
      "src/prod_only.zig": ZIG_INLINE.replace("a + b", "a - b"),
      "src/test_only.zig": ZIG_INLINE.replace("add(0, 0) == 0", "add(1, 1) == 2"),
    });

    const delta = [
      "src/prod_only.rs",
      "src/test_only.rs",
      "src/both.rs",
      "tests/int.rs",
      "src/prod_only.zig",
      "src/test_only.zig",
    ];
    const split = splitDelta(delta, delta, { beforeDir, afterDir });
    expect(split).toEqual({
      testDelta: ["src/both.rs", "src/test_only.rs", "src/test_only.zig", "tests/int.rs"],
      srcDelta: ["src/both.rs", "src/prod_only.rs", "src/prod_only.zig"],
      snapshots: [],
    });
  });
});
