# DRAFT: Don't run a passing test suite twice: testfaf on Vue and Prettier

> **Draft for review. Not published.** All numbers come from one run of
> [`bench/run-real-repo-benchmarks.ts`](../../bench/run-real-repo-benchmarks.ts) on 2026-12-19; the raw
> output is in [`bench/results/real-repos-2026-12-19.json`](../../bench/results/real-repos-2026-12-19.json).

**TL;DR.** On the full unit suites of Vue 3 core and Prettier, testfaf's result cache returns a
verified answer for code it has already seen in **165 ms instead of 6.7 s** (Vue) and **189 ms
instead of 35.7 s** (Prettier). The first run of new code is a different story: on a single
20-thread machine testfaf is **slower** than `vitest` and `jest` on their own (1.6x and 1.07x),
and its `affected` mode ran every test on both repos. This post covers both halves, plus the bugs
the benchmark turned up.

## The problem

Test suites get run far more often than code changes. A coding agent runs the suite after every
edit, and again to check its own work. Several agents on one repository each run it. CI runs it on
push, again on retry, and again on the merge commit. Most of those runs test a tree that has already
passed, and each one costs the full suite.

testfaf is an open-source test runner you host yourself, built to stop paying for those repeats. It
runs on your own hardware: a laptop, a bare-metal Linux box, your own CI runners, or your own
Cloudflare account.

## The approach

1. **Snapshot every revision.** `upload_test` takes a directory, a git URL, or inline files and
   stores an immutable revision under a content hash. Installed dependencies (`node_modules`,
   `.venv`, `target`) are linked into it, not copied, so a revision of Prettier (9,837 files) takes
   about 230 ms to create.
2. **Shard.** Test files are split across N runner processes, run as local processes, in Linux
   namespaces, in Firecracker microVMs, or in containers on your own Cloudflare account. testfaf
   detects 17 runners, including vitest, jest, pytest, go test, cargo-nextest and Maven.
3. **Cache each shard's result by content.** The key covers the revision's hash, a fingerprint
   of the linked dependencies, the runner, the shard's files and the isolation mode. Only passing
   shards are stored. Running an unchanged revision again just reads the stored results back,
   per-shard output included.
4. **Run only what a change can reach.** `affected` mode follows the reverse import graph from
   the last green revision. It is conservative on purpose: when it can't prove a test is
   unaffected, the test runs.

It is exposed as an HTTP API and an MCP server (`upload_test`, `modify_test`, `run_test`,
`send_code_diff`), plus a `testfaf ci` client for any CI system.

## The benchmark

Two well-known JavaScript projects, each pinned to one commit and run as a full suite:

- **Vue 3 core** (`vuejs/core@c4718f1`), vitest: 185 test files, 4,420 tests. The stock command is
  `vitest run --project unit --project unit-gc --project unit-jsdom`, which is every unit project.
  The two `e2e` projects need a browser and are left out on both sides.
- **Prettier** (`prettier/prettier@505faaa`), jest: 1,620 test files and 34,692 tests by jest's
  count. The stock command is plain `jest`.

**Hardware:** one desktop machine with a 12-core / 20-thread Intel Core i7-12700K, 32 GB RAM, and
Linux, on Node 26 and Bun 1.4. testfaf used `process` isolation and 20 shards. Every number is the
median of three runs, taken after one stock warm-up run so that vitest's and jest's own transform
caches were warm for both sides.

What each column measures:

- **Stock**: the project's own command. Both vitest and jest already use every core.
- **testfaf cold**: `run_test` in mode `all` with an empty result cache.
- **testfaf warm**: the same revision run again.
- **One-file change**: one line appended to a source file, which creates a new revision.
  testfaf runs it in `affected` mode, next to the runner's own related-tests mode
  (`vitest related`, `jest --findRelatedTests`).

## Results

| | Vue 3 core (vitest) | Prettier (jest) |
|---|---:|---:|
| Stock full suite | 6.7 s | 35.7 s |
| testfaf, cold | 10.8 s (**1.6x slower**) | 38.3 s (**1.07x slower**) |
| testfaf, warm cache | **165 ms (41x faster)** | 6.3 s\* / **189 ms on a green suite (189x faster)** |
| One-file change, stock related mode | 5.9 s (107 files) | 1.8 s (3 files; **misses the regression, see below**) |
| One-file change, testfaf `affected` | 10.5 s (all 195 files) | 38.4 s (all 1,601 files) |

\* Three Prettier integration tests fail under testfaf (see "Bugs it found"). Failing shards are
never cached, so 3 of 20 shards rerun every time. The "green suite" figure leaves out those three
files (1,598 files in `files` mode): cold 36.7 s, warm 189 ms with 20/20 shards from cache.

### 1. The warm cache is the headline

Once a revision has passed, asking about it again costs one fingerprint of `node_modules` and 20
SQLite reads: 165 ms for Vue and 189 ms for Prettier. That covers the agent that re-runs the suite
"just to be sure", the second agent that checks the first, and the CI retry. The answer carries the
same per-shard stdout and the same pass counts as a real run.

This needed a fix first. On the first run against Vue, the warm cache hit **0 of 20 shards**. Vue is
a pnpm workspace, so testfaf links its `node_modules` entry by entry. That made vitest's own results
file (`node_modules/.vite/vitest/results.json`) a separate link, and since vitest rewrites it on
every run, the dependency fingerprint changed each time. testfaf already ignored that folder when
`node_modules` was linked as a whole, but not in this layout. The fix and a regression test are in
the same change as this benchmark.

### 2. Cold, on one machine, testfaf is slower

vitest and jest already spread one suite over every core. testfaf's 20 shards are 20 separate
vitest or jest processes, and each one repeats module transforms, environment setup and worker
startup that the stock runner does once. That costs 4.1 s on Vue's 6.7 s suite and 2.6 s on
Prettier's 35.7 s suite. On a single box, against a runner that is already parallel, sharding
doesn't help.

Sharding pays off when shards run on more cores than one machine has: Firecracker microVMs on a
bigger host, or a fan-out over containers in your own Cloudflare account. The
[existing benchmarks](../../BENCHMARKS.md) cover those setups. They were not part of this run, so
this post makes no claim about them for these two repos.

### 3. `affected` ran everything, and was right not to trust jest

On both repos testfaf's import graph fell back to running every test:

- **Vue**: `vIf.ts` is imported by `packages/compiler-core/src/index.ts`. testfaf treats a file
  that a test config names as loaded before every test, and it decided `index.ts` was named because
  `rollup.config.js` contains the text `src/index.ts`. The check reads every config file in the
  repo and matches bare file names, which is far too broad. Even with that fixed, Vue's tests import
  its packages by name (`@vue/compiler-core`) through workspace aliases the graph doesn't resolve, so
  most of them would still count as possibly affected.
- **Prettier**: the same check matched `ternary.js` because `eslint.config.js` contains the
  string `"ternary"` as a rule option. Beyond that, Prettier's 1,500+ format tests load Prettier at
  runtime from a path built from `import.meta.url`, and no static import graph can follow that.

`vitest related` did better on Vue: it selected 107 of 185 files and finished in 5.9 s, because
Vite's module graph resolves the aliases.

`jest --findRelatedTests` on Prettier finished in 1.8 s, but it is not a correct answer. It
selected 3 test files, none of them the format tests. To check, we put a real bug in the ternary
printer (`":"` became `": "`):

```text
jest --findRelatedTests src/language-js/print/ternary.js   → 3 suites, 57 tests, all pass
jest tests/format/js/ternaries                             → 33 tests fail
```

So for a Prettier change, the stock fast path misses the regression and testfaf's slow path
catches it. For testfaf, the job is to make the graph more precise without giving up that
property.

### 4. Bugs it found

Running real suites turned up four problems that the 16-file synthetic benchmarks never hit:

1. **The warm cache missed on pnpm workspaces.** Fixed in this change (see section 1).
2. **Fixture folders named `node_modules` become symlinks.** testfaf links every
   `node_modules` folder in a snapshot to save copying, including Prettier's test fixtures under
   `tests/integration/cli/**/node_modules`. Prettier's CLI glob doesn't follow those links, so
   `patterns.js`, `patterns-glob.js` and `with-node-modules.js` fail under testfaf (3 of 34,501
   tests) and pass under plain jest. Not fixed yet.
3. **Test discovery uses testfaf's own file-name patterns, not the runner's config.** For
   Prettier, testfaf finds 1,601 files where jest's `testMatch` finds 1,620. testfaf misses
   `tests/unit/*.js`, which are plain `.js` files outside `__tests__`, plus two others, about 190
   tests in all. It also includes a few fixtures that jest then ignores. For Vue it counts helper
   and benchmark files under `__tests__/` (195 vs 185); vitest skips them, so the 4,420 tests match
   exactly. Not fixed yet.
4. **Vue's E2E specs were detected as a Playwright suite.** They use vitest and Puppeteer. The
   benchmark names the runner (`runner: "vitest"`) to get around this. Not fixed yet.

## Where that leaves testfaf

What these numbers support today: **if your agents or CI run the same revision more than once,
testfaf turns every run after the first into a ~200 ms lookup**. They don't support "testfaf makes
your first run faster on one machine". It doesn't, and the post shouldn't claim it does.

Next up, in order: honor the runner's own test globs, stop linking fixture `node_modules`, narrow
the "named in config" check to the runner's own config, and resolve workspace package aliases in
the import graph.

## Try it

You need Bun, plus Node and your project's own test runner.

```bash
git clone https://github.com/johnstryder/testfaf && cd testfaf
bun install

# One-shot, no server: snapshot a repo, run its suite in shards, print the result.
bun run src/cli.ts run /path/to/your/repo --shards 8
bun run src/cli.ts run /path/to/your/repo --shards 8   # again: served from the cache

# Or run the server (HTTP API + MCP on http://127.0.0.1:8787) and point CI or an agent at it.
bun run serve
bun run src/cli.ts ci /path/to/your/repo --url http://127.0.0.1:8787 --shards 8
```

To reproduce these numbers, put `git` and the two projects' package managers (pnpm, yarn) on
`PATH`, for example with `npx corepack enable --install-directory ~/.local/bin`, then run:

```bash
bun run bench:real --repeat 3 --json results.json
```

The script clones both repositories at the pinned commits into `.testfaf/real-bench/`, installs
them, and prints the table above for your hardware.
