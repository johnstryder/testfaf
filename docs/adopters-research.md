# Adopters research: which outside repos to approach first

Status: research and drafts only. Nobody has been contacted and nothing was opened on another repo. Date: 2026-12-19.

**Goal.** Get 2–3 outside open-source repos running testfaf, so the README can show real users.

**Bottom line.**
- testfaf works on all three repos tried. On a 20-core machine it is 4–9x faster than running pytest serially.
- None of the three runs pytest serially, though. They all use `pytest-xdist`, and against xdist testfaf is between 1.5x faster and 1.2x slower.
- The win an agent loop would notice, rerunning only the tests a change can affect, does not work for pytest yet (finding 3).
- Fix findings 3 and 4 before sending outreach. If you want to send something now, send the narwhals draft: it has the only honest speed claim. Also send the strawberry bug report, which helps them whether or not they ever use testfaf.

---

## 1. Candidates

How these were picked:
- CI time is the median of the last 3 green runs on the default branch, read from the GitHub Actions API on 2026-12-19.
- Only Linux jobs count. testfaf does not run Windows or macOS legs.
- "Agent files" means `CLAUDE.md` or `AGENTS.md` sits at the repo root.
- The list covers runners from [SUPPORT.md](../SUPPORT.md) that this machine could run (Python and JS). There is no Go or Rust toolchain here.

| # | Repo | ★ | Runner | Slowest Linux test job | Agent files | Why it fits |
|---|---|---:|---|---|---|---|
| 1 | [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai) | 21.8k | pytest | **19–22 min per shard** (`test on 3.x (…, shard n/4)`) | CLAUDE.md, AGENTS.md | The slowest suite here. It already splits tests by hand 2–4 ways using a timing baseline, so sharding is a known need. |
| 2 | [marimo-team/marimo](https://github.com/marimo-team/marimo) | 24.0k | pytest (+ vitest) | **19 min** (`Test coverage`); 5 min per Linux matrix leg | CLAUDE.md, AGENTS.md | Large suite of 706 files. Tried below. |
| 3 | [strawberry-graphql/strawberry](https://github.com/strawberry-graphql/strawberry) | 4.7k | pytest via nox | 4.4–4.9 min (`Benchmarks n/4`); 2.6 min unit sessions; 6 min wall | CLAUDE.md, AGENTS.md, `claude.yml` | Small team that already shards by hand and uses Claude in CI. Tried below. |
| 4 | [narwhals-dev/narwhals](https://github.com/narwhals-dev/narwhals) | 1.8k | pytest | 2.5–2.9 min (`pytest-full-coverage`); 4–5 min PySpark | AGENTS.md | Small, active, open to tooling. 10,980 fast tests. Tried below. |
| 5 | [simonw/datasette](https://github.com/simonw/datasette) | 11.8k | Playwright + pytest | **9–11 min** per browser (Playwright) | AGENTS.md | A slow E2E suite, and the maintainer is known for trying new tools. Waits on the warm Chromium VM ([SUPPORT.md](../SUPPORT.md) says "next"). |
| 6 | [payloadcms/payload](https://github.com/payloadcms/payload) | 46.3k | jest/vitest + DB | **11 min ×3 shards** (`Content API Tests`) | AGENTS.md | Already shards. Needs Postgres/Mongo, so it waits on service snapshots (roadmap). |
| 7 | [withastro/astro](https://github.com/withastro/astro) | 64.7k | Playwright, node:test | 11 min (E2E), 8 min (integrations) | AGENTS.md | Two slow suites in runners testfaf supports. A large org, so it will be slow to adopt. |
| 8 | [reflex-dev/reflex](https://github.com/reflex-dev/reflex) | 29.1k | pytest | 5–6 min (`docs-demos`) | CLAUDE.md, AGENTS.md | Heavy agent use; moderate CI time. |
| 9 | [simonw/llm](https://github.com/simonw/llm) | 13.0k | pytest | 2.6–2.9 min ×5 Python versions | AGENTS.md | Each run is short, but a 5-version matrix multiplies it. |
| 10 | [openai/openai-agents-python](https://github.com/openai/openai-agents-python) | 31.4k | pytest | 2.2–3.1 min | CLAUDE.md, AGENTS.md | Built by an agent company. Short suite. |
| 11 | [litestar-org/litestar](https://github.com/litestar-org/litestar) | 8.6k | pytest | 2.5–3.1 min | — | Good pytest fit, but no agent files. |

Checked and left out because CI is already fast (about 1–4 min): Effect-TS/effect, honojs/hono, elysiajs/elysia, vercel/ai, mastra-ai/mastra, colinhacks/zod, fabian-hiller/valibot, unjs/nitro, Kludex/starlette, vuejs/core, browser-use/browser-use.

**Top 3 to try:** strawberry, narwhals and marimo. pydantic-ai has the strongest need. These three are smaller teams more likely to try a new, 0-star tool, and all three are pytest, which runs on this machine. pydantic-ai should be next, once findings 3 and 4 are fixed.

---

## 2. Local trials

**Setup.**
- Machine: 20 CPUs, Linux. Each repo was installed with `uv sync`, using the dependency groups its CI uses.
- testfaf was `main` plus the two fixes in §3 (#34, #35), using `process` isolation, 16 shards and `--runner pytest`.
- Command: `bun run src/cli.ts run <dir> …`. This is the same orchestrator `ci` uses, but it snapshots the local folder, venv included. `ci` itself does not work for Python projects yet (finding 4).
- Each row ran twice in a row on a quiet machine. The two runs agreed within 5%, and the table shows round 1.

| Repo | Tests | Serial `pytest` | `pytest -n auto` | `pytest -n 8` | **testfaf cold** | **testfaf warm** (same tree) |
|---|---:|---:|---:|---:|---:|---:|
| narwhals (CI constructors) | 10,980 | 27.6 s | 10.7 s | 10.5 s | **7.2 s** (3.8x serial, 1.5x xdist) | 0.2 s (16/16 cached) |
| strawberry (no benchmarks) | 6,666 | 126.1 s | 21.5 s | 23.2 s | **26.5 s** (4.8x serial, 0.8x xdist) | 0.4 s (16/16 cached) |
| marimo (`-k "not test_cli"`) | ~13,900 | 617.6 s | 100.9 s | 98.5 s | **70.9 s** (8.7x serial, 1.4x xdist) | 65.3 s (9/16 cached; failing shards rerun) |

Notes:
- **narwhals.** Green, with the same results as plain pytest. testfaf counts xfail as pass, which is why it shows 10,980 against pytest's 10,615 + 365 xfailed. On 4 pinned CPUs, close to a GitHub runner, testfaf with 4 shards took 14.0 s against 16.0 s for `pytest -n 4`. That is about 13%, too little to pitch for CI.
- **strawberry.** Green. A cold run is slower than xdist: each shard pays strawberry's ~1 s import cost, and the slowest shard sets the wall time.
  - An earlier run grouped `tests/django/test_dataloaders.py` with `tests/websockets/test_websockets.py`. That pairing fails 7 `ChannelsHttpClient` tests with plain pytest too: `pytest tests/django/test_dataloaders.py tests/websockets/test_websockets.py` → 7 failed. This is a test-order bug in strawberry, not in testfaf, and §4 has a draft report for it.
- **marimo.** Not green, here or in plain pytest. Serial pytest on this machine fails about 25 tests for environment reasons: `pixi` is missing, plus the tutorial smoke tests and `test_file_overwrite`. testfaf fails 27, and the two sets overlap only in part. testfaf adds the `codegen_data` collection error (finding 5), the checkout-path tests (finding 10), 7 `test_scratchpad_integration` tests and 1 event-loop-policy test. The last two look like file-grouping order dependence, the same kind as strawberry's. It needed two fixes or workarounds to finish at all: finding 2 (fixed) and a raised shard timeout (finding 7). Each row ran once, because a serial run takes 10 minutes. An earlier run on a busier machine took 849 s serial and 145 s with xdist.
- **Warm runs** only help when the tree is byte-for-byte identical, such as an agent rerunning without edits or a CI retry. Any edit misses every shard (finding 3).

---

## 3. What broke, and what was fixed

Fixed in separate PRs (small):

1. **pytest `testpaths` ignored; `test_` matched folders.**
   - On narwhals, testfaf collected `tpch/tests` alongside `tests/`. The two conftests both register `--constructors`, so 2 of 16 shards died with `option names {'--constructors'} already added` and the suite could never go green.
   - The file pattern also let a `test_` folder match, so `tests/schema/test_lazy/type_c.py` was passed to pytest as a test.
   - PR: [#34](https://github.com/johnstryder/testfaf/pull/34).
2. **A test leaving a read-only folder in `TMPDIR` failed the whole run with HTTP 500.**
   - marimo's export tests copy a read-only fake Nix store into `tmp_path`. testfaf's per-shard scratch cleanup (`rmSync`) then threw `EACCES`, and the API returned `{"_tag":"InternalServerError"}` with no message.
   - PR: [#35](https://github.com/johnstryder/testfaf/pull/35).

Open notes, not fixed (too large for a drive-by, or a product decision):

3. **`affected` mode does not trace pytest, and any edit misses every shard.**
   - `GRAPH_RUNNERS` in `src/services/graph.ts` is `bun, vitest, jest, node-test` only. For pytest, `affected` always means "run all". On narwhals, a one-line edit to one test file reran all 305 files.
   - [SUPPORT.md](../SUPPORT.md) says "File-level + Python import graph", which overstates this.
   - The shard cache key includes the whole tree's `snapshotHash` (`src/services/orchestrator.ts`), so any edit misses every shard.
   - Together, these remove the agent-loop win for every Python repo above. Many Python libraries import everything from a large `__init__.py`, so even a working import graph would often reach every test. A useful design probably needs per-test-file keys based on what each file actually imports.
4. **`testfaf ci` (upload over HTTP) does not work for Python projects.**
   - The upload leaves out `.venv`, and the server runs whatever `pytest` is on its own PATH.
   - The project's editable install therefore points at the original checkout, not the uploaded revision. On strawberry all 16 shards failed with `ImportPathMismatchError` on `tests/conftest.py`.
   - The `action.yml` path needs the dependencies already installed on the server, and nothing in the docs says so. Python needs a per-workspace environment story, such as running `uv sync` in the workspace or documenting "run testfaf on the CI runner".
5. **Explicit file arguments bypass pytest's `--ignore` / `collect_ignore`.** marimo's `addopts` ignores `tests/_ast/codegen_data`, but testfaf passes those files by name, so pytest collects them and errors.
6. **No way to pass runner arguments.** narwhals needs `--constructors=…` and marimo needs `-k "not test_cli"` plus env setup. `--filter` covers `-k`; anything else works only through `PYTEST_ADDOPTS` in the server's environment.
7. **The default 60 s shard timeout is too low for real suites, and timeouts are opaque.**
   - With 16 shards, marimo's slowest shards ran past 60 s.
   - One shard hung on a `multiprocessing` child until the timeout. It never hung in plain pytest, so it is probably sensitive to which files share a process.
   - Timed-out shards are not cached, so they rerun every time.
8. **The 15 MB upload cap.** marimo's tracked tree is about 97 MB, mostly frontend, so `testfaf ci` refuses it. The only way around it is `--git-url`.
9. **Every detected suite runs by default.** strawberry's Playwright e2e suite was also sharded, and its 4 shards failed with `playwright not found`. `--shards 16` then reported 20 shards. This is reasonable, but noisy for someone trying testfaf for the first time.
10. **Tests that assume they run in the repo checkout fail in the workspace copy.** Two marimo `…does_not_shadow_marimo` tests and one editable-install test fail for this reason. This has the same root cause as finding 4.

---

## 4. Outreach drafts (not sent)

Do not send these before findings 3 and 4 are fixed, except the strawberry bug report (4b), which stands on its own.

### 4a. narwhals: GitHub Discussion (or a message to a maintainer)

> **Title:** Ran narwhals' pytest suite through a sharded test runner: notes and numbers
>
> Hi! I maintain [testfaf](https://github.com/johnstryder/testfaf), a small self-hosted tool that shards a test suite across processes or microVMs and caches results by content. I tried it on narwhals as a real-world check and wanted to share what I saw. No ask beyond "is this interesting?"
>
> On a 20-core Linux box, with the constructors from `pytest.yml` (`pandas,pyarrow,polars[eager],polars[lazy]`):
> - serial `pytest tests`: 27.6 s
> - `pytest -n auto`: 10.7 s
> - testfaf, 16 shards: 7.2 s (rerunning an unchanged tree: 0.2 s)
>
> On 4 cores, about the size of a GitHub runner, the gain over `pytest -n 4` is only about 13%, so I don't think it's worth changing your CI. The bigger use is giving coding agents a fast, cached test loop on a dev box. I saw narwhals has an AGENTS.md.
>
> narwhals also turned up a bug on my side: I wasn't honoring `testpaths`, so `tpch/tests` got mixed into `tests/` and the two conftests clashed on `--constructors`. That's fixed now. Happy to share the exact setup if anyone wants to try it. Thanks for the very clean test suite!

### 4b. strawberry: bug report (useful whether or not they ever use testfaf)

> **Title:** `tests/websockets/test_websockets.py` fails after `tests/django/test_dataloaders.py` in the same process
>
> Running these two files together in one pytest process fails 7 `ChannelsHttpClient` tests:
>
> ```
> uv sync
> uv run pytest -p no:cacheprovider tests/django/test_dataloaders.py tests/websockets/test_websockets.py
> # 7 failed, 36 passed
> # RuntimeError: Database access not allowed, use the "django_db" mark, or the "db" or "transactional_db" fixtures to enable it.
> ```
>
> Each file passes on its own (`tests/websockets/test_websockets.py`: 42 passed). It looks like state from the Django dataloader tests leaks into the Channels websocket tests. xdist's default distribution happens to keep them apart in CI, which is probably why nobody has hit it.
>
> Found at `dbd64b5` while running the suite through a sharding tool ([testfaf](https://github.com/johnstryder/testfaf)) that groups files differently from xdist. Happy to dig into a fix if that helps.

Optional follow-up, only if they respond well:

> If it's interesting: on a 20-core box the full unit suite (excluding benchmarks) took 126 s serial, 21.5 s with `-n auto`, and 26.5 s with testfaf's 16 shards. So it's no faster than xdist on one machine yet; its value is cached reruns for agents. Not pushing it, just context for how I found the bug.

### 4c. marimo: message to a maintainer (send after findings 3–5 are fixed)

> **Title:** Sharded run of marimo's backend tests: numbers, plus two tests that depend on the checkout path
>
> Hi! I build [testfaf](https://github.com/johnstryder/testfaf), a self-hosted runner that shards pytest suites across processes or microVMs and caches results by content. I used marimo's backend suite as a stress test because it's big and realistic.
>
> On a 20-core Linux box (`pytest tests -k "not test_cli"`): serial 618 s, `-n auto` 101 s, testfaf with 16 shards 71 s.
>
> Things I noticed that might be useful to you:
> - `test_launch_module_in_working_directory_does_not_shadow_marimo` and `test_export_module_in_working_directory_does_not_shadow_marimo` fail when the suite runs from a copy of the repo that uses the original checkout's editable install. That's probably expected, but it's worth knowing if you ever run tests from a worktree.
> - The export tests leave a read-only directory tree in `tmp_path`, which broke my cleanup. That's fixed on my side, but other tools that reuse `TMPDIR` may hit it too.
>
> No ask, just sharing. If faster local or agent test loops are interesting for marimo (I saw the CLAUDE.md), I'd be glad to help set it up.

### Example workflow (narwhals): checked locally, not proposed yet

This runs testfaf on the GitHub runner itself, so no server is needed. Every command was checked on this machine. The `taskset -c 0-3` run is the 4-core equivalent: 14.0 s against 16.0 s for `pytest -n 4`. That gain is too small to justify a PR today, so keep this for when cached and affected reruns work for pytest.

```yaml
name: PyTest (testfaf)
on: [pull_request]
permissions: {}
jobs:
  pytest-testfaf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { persist-credentials: false }
      - uses: astral-sh/setup-uv@v7
        with: { python-version: "3.11" }
      - uses: oven-sh/setup-bun@v2
      - name: Install testfaf
        run: |
          git clone --depth 1 https://github.com/johnstryder/testfaf "$RUNNER_TEMP/testfaf"
          (cd "$RUNNER_TEMP/testfaf" && bun install --frozen-lockfile)
      - name: pytest, 4 shards
        env:
          PYTEST_ADDOPTS: --constructors=pandas,pyarrow,polars[eager],polars[lazy]
          TESTFAF_DATA_DIR: ${{ runner.temp }}/testfaf-data
        run: >-
          uv run --group tests --group plugins --extra pandas --extra polars --extra pyarrow
          bun run "$RUNNER_TEMP/testfaf/src/cli.ts" run . --runner pytest --shards 4
```

Before proposing it, pin the clone to a released tag or commit that includes #34. Without that fix, narwhals' `tpch/tests` breaks 2 shards.

---

## 5. README "Used by"

Not added. An empty "Used by" heading tells visitors there are no users. Add the section with the first real adopter, as a list of links, each with a short line on the setup.

## 6. Suggested order

1. Merge #34 and #35.
2. Fix finding 3 (pytest import graph and per-file cache keys) and finding 4 (Python environments for `ci`). These turn "about as fast as xdist" into "agent reruns take seconds".
3. Send 4b (strawberry bug) at any time. Send 4a (narwhals) after step 1. Send 4c (marimo) and approach pydantic-ai after step 2.
