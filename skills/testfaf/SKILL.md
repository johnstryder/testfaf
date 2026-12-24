---
name: testfaf
description: Run a repo's tests through the testfaf MCP server, affected tests first and the full suite last. Use when changing code, fixing a bug, writing a regression test, or checking a branch before a pull request, if the testfaf tools are connected.
---

# Test changes with testfaf

testfaf snapshots a repo once, then runs the tests each diff can affect.

If the testfaf tools are missing, the server is not running. Ask the user to start it with `bunx testfaf serve` (needs Bun 1.3+), which listens on `http://127.0.0.1:8787/mcp`.

## 1. Upload once

Call `upload_test` with `name` and `sourceDir` (absolute repo path). Keep `workspaceId` and the first `revisionId` for the whole session. If the server runs in a container or on another machine, it cannot see your paths: send `gitUrl` or inline `files` instead.

## 2. Send each edit

Call `send_code_diff` with `workspaceId` and the `git diff` of the edit. Each diff applies on top of the latest revision, so send only what changed since the last one, or pass the first `revisionId` as `baseRevisionId` and send the whole diff every time. New files must be in the diff (`git add -N <file>` first).

To delete files or send whole files, use `modify_test`, then `run_test` with `mode: "affected"`.

Fix the code and repeat until `ok` is true.

## 3. Read the result

- `failedTests` names the failures (bun, vitest, pytest, rstest, maestro, go-test, cargo-nextest, maven, gradle, playwright). For other runners read `shards[].stderr`.
- `selection.coverage: "graph"` means only tests linked by imports ran. Only bun, vitest, jest, node-test and rstest are narrowed; other runners run everything.
- `flakeStatus` already includes reruns. `failed` is a real failure. Report `flaky`; don't rerun to get green.
- `integrity.notes[]` flags an edit that may weaken tests. Fix the code instead, or tell the user why the test change is intended.
- `failBefore.tests[]` (bun) says whether a new test fails without the fix. `passes_on_both` means it does not reproduce the bug, so tighten it.

## 4. Before finishing

1. Call `run_test` with `mode: "all"`. This is the gate; an `affected` pass is not.
2. For JS/TS changes, call `mutate_diff`. Each surviving mutant is a change no test notices. Add the missing assertions.
3. Tell the user the final `revisionId`, the pass and fail counts, and any flaky tests or integrity notes.

Never skip, delete or loosen a test, or mock the code under test, to turn a run green.
