# E2E test selection: the HTTP-boundary gap

Status: first slice implemented in #PR (2026-12-19): boundary tests, un-mark green, re-selecting escapes, and `externalRef`. Still open: the `selection_report` tool, the config map (B), route extraction (C) and coverage (D). Written 2026-12-18.

## 1. The gap, confirmed in code

`mode: "affected"` selects tests by walking a reverse **import** graph. An E2E spec reaches app code over HTTP, so no import edge leads from the server code to the spec.

> **Update after #13.** The import graph is now used only for `bun`, `vitest`, `jest` and `node-test`; every other runner, Playwright, pytest and Go included, runs all of its tests under `affected` (`src/services/graph.ts:108-109`, `:217`). A changed file that no test imports, a deleted file, or a file the test config loads also forces a full run (`graph.ts:221-226`, `:264-276`), and an empty selection is green only when nothing changed since the last green run (`src/services/orchestrator.ts:180-207`). So the Playwright scenario below no longer gives a silent green. The gap that remains is a JS unit-runner suite (vitest/jest/bun/node-test) in which a test reaches the code over HTTP while some *other* test imports the changed file: the graph then selects only the importers.

| What | Where |
|---|---|
| Only a **relative** specifier becomes an edge. Since #13 a bare import that is not a known installed package (e.g. a `@/api/...` alias) marks the importer *unclear*, and unclear files and their importers are always selected | `src/services/graph.ts:233-255`, `:278` |
| Reverse-dep map built only from JS/TS files (`CODE_FILE`); Python is no longer traced | `src/services/graph.ts:228-255` |
| Walk from changed files through importers; a test is selected only if the walk reaches it. Since #13, a changed file that reaches no test forces a full run | `src/services/graph.ts:257-279`, `:266-270` |
| Config/lockfile names, files runners load by themselves, deleted files, and files the test config reaches force a full run. `playwright.config.ts` is the only E2E-related name | `src/services/graph.ts:31-43`, `221-226`, `264-276` |
| ~~An empty selection returns `ok: true`, 0 tests, no shards. **A silent green.**~~ Fixed in #13: an empty selection is `ok: true` only when nothing changed since the last unfiltered green run of this runner; otherwise `ok: false` with a `message` | `src/services/orchestrator.ts:203-236` |
| `sel.reason` is computed, then dropped. It never reaches the response | `src/services/orchestrator.ts:180-190`; `RunTestResponse` in `src/schema.ts:151-171` has no reason/selection field |
| No run history is stored. The only tables are `workspaces`, `revisions`, `green_runs` (which revisions were proven green, per runner; added in #13) and `shard_cache` | `src/services/snapshot-store.ts:364-397` |
| A run uses only the primary suite. Playwright scores 0.94 when a unit runner exists, so in a mixed repo vitest/jest (0.97-0.99) wins and E2E runs only with `runner: "playwright"` | `src/services/detector.ts:410-411`, `587-590`, `632-636`; `orchestrator.ts:163-166` |

Scenario: change `src/api/checkout.ts`, then `run_test {mode:"affected", runner:"playwright"}`. `e2e/checkout.spec.ts` imports only `@playwright/test` and page objects, so it gets 0 selected and `ok: true`. Nothing in the response says the selection was empty because of a boundary, not because the change was safe. (Before #13. Now Playwright is not a graph runner, so this call runs every spec, `graph.ts:217`.)

The shard cache is **not** part of the problem. `snapshotHash` hashes every file in the workspace (`fingerprint.ts:42-70`, moved out of `snapshot-store.ts` in #13), so `mode: "all"` never serves a stale E2E result.

### Other runners

Since #13 neither pytest nor Go is traced: `affected` runs all of their tests (`graph.ts:109`, `:217`), so the two pytest cases and the Go case below describe the code before #13. They still show what an import graph for those runners would have to handle.

- **pytest, in-process client** (`TestClient(app)`, Flask `app.test_client()`, Django `Client`). The test imports `app`, which imports routers, so the import graph covers it **if** module resolution works. Resolution only tried `<root>/<mod>.py` and a sibling path (the same logic now survives only in `resolveSpecOnDisk`, `graph.ts:319-329`). A `src/` layout or an installed package breaks the edge and leads to the same silent 0.
- **pytest, live server** (`requests`/`httpx` against uvicorn or docker-compose, often started in `conftest.py`). Same gap as Playwright. A `conftest.py` change forces a full run, but a server change does not.
- **Go.** Go imports are never parsed: `extractImports` handles only JS and Python (`graph.ts:58-77`). Selection for Go was the dir-match fallback, which ran only when the graph found nothing; #13 removed it, and Go now always runs in full under `affected`. As a result:
  - An integration package such as `./e2e` or `./test/integration` that calls `httptest.NewServer(router)` or a live binary is selected only when a file inside that dir changes.
  - A package-to-package import break is missed too. This is a separate, broader Go gap.
- **Pattern.** Every runner whose tests cross a process or network boundary (HTTP, gRPC, queue, DB schema/migrations, env/config, templates) has this gap. Playwright is only the most visible case.

## 2. Fix options, cheapest to richest

Rule for all of them: **if the mapping doesn't know a file, run the boundary suite.** A changed file that no mapping covers must widen the selection, not shrink it.

| # | Option | Build cost | Run cost | Accuracy | Failure mode |
|---|---|---|---|---|---|
| A | **Boundary suites always run in full** under `affected` (Playwright by default; opt-in for pytest/Go dirs) | Very low: one flag per suite | Full E2E on every affected run. Cache helps only on reruns of the same snapshot | 100% recall, 0% savings | Slow loop, so people stop using `affected` for E2E. Doesn't help pytest/Go until those are tagged. |
| B | **Config map** of globs to specs (`src/api/checkout/** -> e2e/checkout*.spec.ts`), plus "unmapped server file means all E2E" | Low: parse a JSON/TS file, glob match | ~Zero | As good as the map. Rots quietly | Map drifts as routes move. New endpoints go unmapped (the fallback saves you, but costs a full run). Humans don't maintain it, though agents might. |
| C | **Route extraction**: URLs from specs (`page.goto`, `request.*`, `waitForResponse`, `route()`, `baseURL`) matched against server route definitions, then each handler's forward import closure | Medium: per-framework extractors (Next.js `app/**/route.ts` and `pages/` are easy; Express/Hono/Fastify `app.get(...)`, FastAPI decorators, chi/gin `r.Get`) | Cheap static pass, cacheable per file hash | Medium | **Click-navigation**: the spec visits `/cart`, clicks "Pay", and the browser POSTs `/api/checkout`, which the spec text never names. Partial fix: also extract `fetch('/api/...')` strings from front-end code in the visited page's import closure. Also missed: template-string URLs, shared middleware/auth/DB layers (touched by every route), non-code changes. |
| D | **Coverage-based**: record which server files (and client bundles) each spec executes | High: server coverage hooks per language (`NODE_V8_COVERAGE` on the `webServer` process, coverage.py, Go `-cover` binaries + `GOCOVERDIR`, Playwright `page.coverage` for Chromium JS), plus per-spec attribution | Instrumented mapping runs (~1.2-2x slower), nightly or on demand. Selection itself is free | Highest for code paths | **Staleness**: the map is from commit N. New files or branches aren't in it, so the fallback triggers. Attribution needs one spec per server process, or a request header (`x-testfaf-spec`) + AsyncLocalStorage. Non-deterministic paths. Blind to SQL migrations, templates and env. |

Each option adds to the one before it rather than replacing it: D still needs B's escape hatch for non-code files, and A as the fallback.

## 3. Data testfaf would need to capture

| Option | Capture | Store |
|---|---|---|
| A | Per suite: `boundary: true` (default for playwright; user flag for others) | `detected_json` on the revision |
| B | The map file and its hash. Per selected spec: which rule matched. Per changed file: whether any rule covers it | Revision + run record |
| C | Per spec: extracted URL patterns + method. Per server file: routes it defines. Route→handler→closure index, keyed by file content hash (same pattern as `parseCache`, `graph.ts:155-171`) | New `route_index` table, content-addressed |
| D | Per (spec, mapping run): set of server/client files executed, plus the snapshot hash it was recorded on. Mapping run metadata (date, revision, pass/fail; only passing specs give a trustworthy map) | New `coverage_map` table |
| **All** | **A run record**: mode, per-suite selection reason, selected/skipped spec list with per-spec reason, changed files, files no mapping covers, result per spec | New `runs` table. This is the prerequisite for every dashboard panel |

## 4. Dashboard surfaces

| Panel | Question it answers | Who | Build? |
|---|---|---|---|
| **Selection coverage per run** (per suite: `full` / `graph` / `mapped` / `boundary-blind`, with a reason) | "Can I trust this green?" | **Agent first**: it decides whether to escalate to `mode:"all"`. Human glance | **Yes, first.** Ship it as a response field before any UI. |
| **Uncovered changes** (changed files no import path, map rule or coverage entry reaches) | "Which parts of this diff have zero test protection?" | Agent + reviewer | **Yes.** The most actionable panel. Better than a confidence score because it names files. |
| **Skipped by selection, and why** (per spec: no import path / no route match / no map rule / not in coverage) | "Why didn't `checkout.spec.ts` run?" | Human, while debugging | **Yes, cheap** once per-spec reasons exist. Show counts by reason, expandable. |
| **Unmapped specs** (specs with no route, rule or coverage entry, so they only run on a full run) | "Which E2E specs does selection never pick?" | Maintainer | Yes, once B/C/D exist. Pointless under A. |
| **Escaped regressions**: spec S failed under `all` on revision R, but an `affected` run on R (or on an ancestor with a subset diff) skipped S and reported green | "How often does selection lie?" (measured recall) | Human; trust / tuning | **Yes, but second.** This is the only ground truth. It needs the `runs` table, and the "same revision" version is exact and cheap. |
| Map staleness (age / commits since the coverage map was recorded, % of changed files new since then) | "Is the coverage map still valid?" | Maintainer | Only with D. |
| Time saved vs. risk (skipped spec-seconds next to escape rate) | "Is selection paying for itself?" | Human / lead | Later. A single number on the escaped-regression panel is enough. |
| Route/spec graph visualisation | — | — | **No.** Pretty, but it doesn't answer a decision. |
| A single "confidence %" score | — | — | **No.** It reads as made up. Use the `coverage` value + uncovered-files list instead. |

## 5. Recommended first slice

1. **Stop the silent green**, with no new selection logic (the empty-selection green itself was fixed in #13; the steps below are still open):
   - Return the selection reason and a `selection` block (`coverage`, `reason`, `uncoveredChangedFiles`) in `RunTestResponse`.
   - Mark Playwright (and suites the user flags) `boundary`. Under `affected`, a boundary suite with 0 graph hits and any changed non-test source file gets coverage `boundary-blind`. Then either run it in full (option A, default) or return `ok: true` with that coverage when the caller opts out.
   - Update `AGENT.md`: "if `selection.coverage` is `boundary-blind`, run `mode: "all"` before finishing."
2. **Persist runs** (`runs` table with per-spec selected/skipped + reason). Use it to build the escaped-regression check for the same revision.
3. Then **B (config map)**, with the "unmapped file means run all" rule, plus the Uncovered changes and Unmapped specs panels.
4. Only once escape data shows A/B is too slow or too loose: **C for Next.js file routes** (cheapest framework), then D.

## Decisions (2026-12-18)

| # | Decision | Status |
|---|---|---|
| 1 | **`boundary-blind` default: run the boundary suite in full.** | Already true since #13: Playwright, pytest and Go are not graph runners, so `affected` runs them in full. `boundary-blind` can't occur, so there is no opt-out flag to add. |
| 2 | **`affected` runs every detected suite**, not just the primary, with each suite reported in a nested `suites[]`. | #15 (merged). It also applies to `mode: "all"`, so the final gate never covers less than `affected`. A suite whose files an earlier suite owns is left out. |
| 3 | **Config map (B): agents propose, humans approve.** testfaf suggests rules from escaped regressions and uncovered files; a person commits them. | Not started. Waits on escape data. |
| 4 | **Surface: response fields + an MCP `selection_report` tool first.** Any web UI lives in testfaf-web, built on the same data. | `selection: {coverage, reason}` on every run: #14 (merged). `selection_report` tool: not started; it reads the `runs` table from #20. |
| 5 | **Go import parsing is a separate track**, out of scope for this E2E work. | Out of scope. |
| 6 | **Escapes count on the same revision only**: an `affected` run and an `all` run on the same `revisionId`. | #20: `runs` table + `suites[].escape`. |

`selection.coverage` shipped as `full` / `graph` / `unchanged` / `files`. `mapped` arrives with option B. `uncoveredChangedFiles` was dropped: since #13 a changed file that reaches no test forces a full run, so the list would always be empty.

## Settled later (2026-12-18)

7. **A failed full run un-marks green.** Any unfiltered `mode: "all"` run that fails on revision R deletes R's `green_runs` row for that runner. Escapes are one case of this. The next `affected` run then reaches back to an older green revision, so it re-selects the escaped tests instead of skipping them again. **Done in #PR.** Reaching back alone re-selects only what the graph links to the change, so the escaped files themselves are now kept in `runs.escaped_json` and added to every `affected` selection on that chain until a run is green (`escapedSinceGreen`). Running everything after any failed full run was tried and rejected: it breaks affected-oracle LAW 2 (a red graph-reached test must not widen the next selection).
8. **Boundary suites and the cache:** `run_test` takes an optional `externalRef` (for example, the commit SHA of the app the E2E suite drives), which goes into the boundary suite's cache key. Without it, boundary suites (Playwright, live-server pytest) skip the cache, so a pass is never reused after an app outside the workspace changes. **Done in #PR**, per shard: a shard holding any boundary test skips the cache unless `externalRef` is given, and then `externalRef` is in its key. Also on `send_code_diff`, `testfaf ci --external-ref` and the Action's `external-ref` input.

## What shipped for the remaining gap (2026-12-19)

The slice in §5 marks whole *suites* boundary, which cannot close the gap that remains: the HTTP-reaching test sits in the same vitest/jest/bun/node-test suite as the unit tests, and the graph does have hits. So the marking moved down to test files, with option A's rule unchanged: **a boundary test runs under `affected` whenever any non-test file changed.**

- **Boundary test** (`DependencyGraph.boundaryTests`, `graph.ts`): every Playwright test; for graph runners, a test that reaches a network-using file which is a test itself or only serves tests (a file reached from a non-test file nothing imports is app code, whose tests usually mock the network, so it does not count); for pytest, a test that imports `requests`/`httpx`/`aiohttp`/… or sits under a `conftest.py` that does; for any runner, a test (or, for JS, a file it imports) marked `@testfaf-boundary`. Network use means `fetch(`, `new WebSocket`/`EventSource`/`XMLHttpRequest`, `Bun.connect`, a `localhost`/`127.0.0.1` URL literal, or importing `node:http(s)`, `net`, `undici`, `axios`, `supertest`, `ws`, `@playwright/test`, ….
- `selection.coverage` stays `graph` (or `full` when everything ends up selected); `selection.reason` counts the boundary tests. No `boundary-blind` value was added: a boundary test is always run, never reported as unseen.
- **Oracle:** `affected.oracle.ts` gained an `http` link: a test asks a server, spawned by a bun preload and loading modules by name, for a module's value while another test imports the edited module. With boundary selection switched off it finds the false green; with it on, LAW 1 and LAW 2 hold.
- **Known blind spots:** a test that reaches the app in a way the scan cannot see (a helper the app also uses, a computed `fetch`, gRPC or a database without one of the listed clients). The `@testfaf-boundary` pragma covers them, and an escape (decision 7) re-selects the test once a full run has caught it.
