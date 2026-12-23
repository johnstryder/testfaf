# Using `testfaf` (Agent & MCP Instructions)

Drop this file into your coding agent’s instructions (`AGENTS.md`, `CLAUDE.md`, or a custom skill) to give it sub-second, Firecracker-isolated test execution.

## 1. Start & Connect

Start the server once:
```bash
bun run serve
# Listening on http://127.0.0.1:8787
# MCP: http://127.0.0.1:8787/mcp | OpenAPI: http://127.0.0.1:8787/openapi.json
```

Register the Streamable HTTP MCP server in your agent client:
```json
{
  "mcpServers": {
    "testfaf": {
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

If the server sets `TESTFAF_API_TOKEN`, add the token as a header: `"headers": { "Authorization": "Bearer <token>" }`, or `"X-API-Key": "<token>"` for clients that only take a key header. See the [README quickstart](./README.md#2-connect-your-agent) for exact Claude Code, Cursor and Codex configs.

## 2. The Agent Loop

Only these tools exist — **never guess test runner flags or shell out to slow CI**:

1. **`upload_test`** *(once per repo/session)* — Snapshots the repo and auto-detects the runner (see [SUPPORT.md](https://github.com/johnstryder/testfaf/blob/main/SUPPORT.md) for all supported runners) + all test files. Save the returned `workspaceId`.
2. **`modify_test`** *(after each edit)* — Sends only your changed `files`, `deletePaths`, or unified git `patch` (works for both **app code** and **tests**). Forks an immutable `revisionId` without touching the base snapshot.
3. **`run_test`** *(tight loop + final gate)* — Runs parallel shards with content-addressed caching:
   - During iteration: pass `mode: "affected"` (runs only tests impacted by your edit).
   - Before finishing / PR: pass `mode: "all"` (full sharded suite).
   - Pass `isolation: "firecracker"` for real KVM microVM isolation (or `"process"` for local host speed).

**Shortcut:** **`send_code_diff`** does steps 2 and 3 in one call: send your `git diff` and get back the new `revisionId` and the result of the tests that diff can affect.

4. **`mutate_diff`** *(once green, before finishing)* — Checks that your tests actually guard your change. It mutates only the JS/TS lines your revision changed and runs the whole suite against each mutant. Each **surviving mutant** is a change to your code that no test notices, usually a missing assertion or a mock standing in for the code under test. Add or tighten tests until the survivors that matter are gone.
5. **`flake_status`** *(read-only)* — Inspects a repo's flake rate, quarantine state (`none`, `proposed`, or `quarantined`), and recent red-to-green flips, for one test or all tests with flake/quarantine history.
6. **`propose_quarantine`** *(when a test is flaky)* — Creates a pending quarantine proposal for an admin with your `reason`. Never applies quarantine and never changes `ok`.

## 3. Exact Payloads (MCP `tools/call` or HTTP `POST /v0/<tool>`)

### Upload a local repo or inline files
```json
// POST /v0/upload_test  (or MCP tool: upload_test)
{
  "name": "my-app",
  "sourceDir": "/abs/path/to/repo"
}
```
*(Or pass `"files": { "src/add.ts": "...", "test/add.test.ts": "..." }` or `"gitUrl": "https://..."`.)*

### Apply edits (code and/or tests)
```json
// POST /v0/modify_test  (or MCP tool: modify_test)
{
  "workspaceId": "ws_abc123",
  "files": {
    "src/add.ts": "export const add = (a: number, b: number) => a + b;\n"
  }
}
```
*(Or pass `"patch": "<unified git diff>"` and/or `"deletePaths": ["old.test.ts"]`.)*

### Run tests fast
```json
// POST /v0/run_test  (or MCP tool: run_test)
{
  "workspaceId": "ws_abc123",
  "mode": "affected",
  "isolation": "firecracker",
  "shards": 8
}
```

### Send a diff and test it in one call
```json
// POST /v0/send_code_diff  (or MCP tool: send_code_diff)
{
  "workspaceId": "ws_abc123",
  "diff": "diff --git a/src/add.ts b/src/add.ts\n--- a/src/add.ts\n+++ b/src/add.ts\n@@ -1 +1 @@\n-export const add = (a, b) => a - b;\n+export const add = (a, b) => a + b;\n"
}
```
*(`mode` defaults to `"affected"`: every test this diff, or anything changed since the last green run, can break. Pass `"mode": "all"` for the final gate. Read `ok` and `run.shards[]` exactly as for `run_test`; a diff that does not apply returns `400` and no revision.)*

### Check that your tests guard the change
```json
// POST /v0/mutate_diff  (or MCP tool: mutate_diff)
{
  "workspaceId": "ws_abc123",
  "minScore": 0.8
}
```
*(Mutates the latest revision's changed lines against its parent; pass `revisionId` / `againstRevisionId` to pick others, e.g. the revision before your whole fix attempt. Read `score` and `hunks[].survivors[]`: each has `file`, `line`, `operator`, `original → replacement` and the `mutatedLine`. `timeout` mutants (usually infinite loops) count as caught. If the unmodified revision fails its own tests, `ok` is false and nothing is scored. `operators` narrows the groups: `relational`, `equality`, `arithmetic`, `logical`, `literal`, `statement`.)*

### Inspect flake history (read-only)
```json
// POST /v0/flake_status  (or MCP tool: flake_status)
{
  "workspaceId": "ws_abc123",
  "test": "test/ws.test.ts"
}
```
*(Omit `test` to list every test in the repo with flake or quarantine history. Returns `tests[]` with `flakeRate`, `flips`, `runs`, `lastFlipAt`, `quarantineState` (`none`, `proposed`, `quarantined`), `quarantineReason`, `proposedAt`, and `recentFlips[]`. Strictly read-only.)*

### Propose a flaky test for quarantine
```json
// POST /v0/propose_quarantine  (or MCP tool: propose_quarantine)
{
  "workspaceId": "ws_abc123",
  "test": "test/ws.test.ts",
  "reason": "Flipped fail -> pass on identical revision (run_abc123)"
}
```
*(Creates or updates a pending quarantine proposal for an admin and returns `proposalId`, `quarantineState: "proposed"`, and `applied: false`. Proposing quarantine never changes `run_test.ok`.)*

## 4. Agent Rules of Thumb
- **Upload once, reuse `workspaceId`:** never re-upload the whole repo between edits; always use `modify_test`.
- **Iterate with `mode: "affected"`:** skips 95–99% of untouched tests via reverse import graph.
- **Keep caching on:** omit `noCache` so unchanged shards return in ~1ms (`cached: true`). Only passes are cached, so a failure always runs again.
- **Every suite runs:** `mode: "all"` and `"affected"` run every detected suite (e.g. vitest, Playwright and pytest in one repo), unless you pass `runner`. `ok` is true only if every suite passed; `suites[]` has each suite's own `ok`, `selection` and `shards`. A runner that is not installed fails its suite with exit code 127.
- **Check how tests were chosen:** `selection.coverage` is `full` (every test ran), `graph` (only tests the import graph links to your change), `unchanged` (nothing changed since the last green run) or `files` (the files you named); `selection.reason` says why. A `graph` green covers only what imports reach: before finishing, run `mode: "all"`.
- **Boundary tests:** a test that reaches the code over the network (HTTP, WebSocket, a client such as `supertest` or `axios`, a `localhost` URL), itself or through a helper only tests use, runs under `affected` whenever any non-test file changed, even if the import graph does not link it to the change. Playwright and Cypress tests always count. If a test reaches the app in a way testfaf cannot see (a server started elsewhere, gRPC, a database), put `// @testfaf-boundary` (or `# @testfaf-boundary` in Python) in the test or its helper.
- **Apps outside the workspace:** a boundary test's pass is never reused from the cache, because the app it drives may have changed. If that app has a version, pass it as `externalRef` (e.g. its commit SHA): passes are then reused for the same `externalRef` only.
- **Escapes:** when a `mode: "all"` run fails a file that an earlier green `affected` run of the same revision skipped, that suite's `suites[].escape` names the files and the `affectedRunId`. The `affected` green was wrong for those files, so don't trust a `graph` green for that kind of change. A failed unfiltered `all` run also un-marks the revision green, and later `affected` runs select the escaped files again until a run is green.
- **Trust `flakeStatus`; do not rerun:** every failing shard has `shards[].flakeStatus` and `shards[].attempts`. When in doubt (a file in the shard flipped before, or passed on the green parent revision), testfaf has already rerun the red up to twice. `failed` (e.g. `["fail","fail","fail"]`) is a real red: fix it. `flaky` (`["fail","pass"]`) failed and then passed on the same content: the shard stays `ok: false`, so check `flake_status`, call `propose_quarantine` with the evidence, and report it instead of rerunning or adding skips. `timeout` hit `timeoutMs` and is not rerun.
- **Test-weakening notes:** `modify_test`, `send_code_diff` and `mode: "all"` runs may carry `integrity.notes[]`: a test skipped or no longer found, a test file deleted, fewer tests or assertions, more skipped or fewer run than at the last green revision, a `filter` on the final run, and `red_to_green_test_only` (a run failed, then only test files changed, and now it passes). They never change `ok`. If a note fires, fix the code rather than the test, or say why the test change is intended.
- **Fail-before (bun):** when a run includes test files you added or changed since the last green revision, and source changed too, those tests also run on the last green revision's source. `failBefore.tests[]` labels each one: `fails_correctly` (an assertion fails without your change, so the test guards it), `passes_on_both` (it would pass without your change too), `fails_wrong_reason`, `errors_on_before`, `fails_after` or `flaky_on_before`, with a `reason`. It is information only: it never changes `ok`.
- **Read structured failures:** start from `failedTests` (ids like `test/refund.test.ts::refund > caps at the total`; bun, vitest, pytest, rstest and maestro). `shards[].tests` has each test's `kind`, `message` and `line`. Otherwise inspect `shards[].ok`, `shards[].failed`, and `shards[].stderr` to fix failing assertions, then loop `modify_test` → `run_test`. No `failedTests` means the names are not known, not that nothing failed.
- **Read shard timing:** each shard has `dispatchedAt`, `readyAt`, `workStartAt` and `endAt` (ms since the call began; `workStartAt − dispatchedAt` is startup), and `cachedFromMs` on a cache hit. `imbalance.maxOverMean` well above 1 means one shard held the run up. If `imbalance.floorMs` is close to the slowest shard, a single file sets the floor, so use fewer shards or split that file. Pass the same `repo` to `upload_test` on every upload so testfaf learns per-file durations and balances shards across uploads.
