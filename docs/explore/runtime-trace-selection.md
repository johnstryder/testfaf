# Runtime trace selection and per-shard cache keys

Status: design, settled 2026-12-19. Code lands in the PRs listed in §8. Written against `66e82b7`.
Terms follow `docs/GLOSSARY.md`.

## TL;DR

- Today `affected` narrows the selection only for `bun`, `vitest`, `jest` and `node-test`. Every other runner runs in full. The shard cache key contains the whole-repo `snapshotHash`, so editing any file misses every shard.
- Fix both with one mechanism: record which files each shard actually touches while it runs, the approach Nx Ultracache and Blacksmith Selective Execution take. It works at the syscall level, so it is the same for every runner and language.
- A test is skipped only when every input it touched last time is unchanged. A shard's cached result is reused only when every input that shard touched is unchanged.
- A changed lockfile, manifest, config or migration runs the whole suite first, whatever the trace says.
- `--explain` says, per test, why it ran or was skipped.

## 1. The two gaps, confirmed in code

| Claim | Evidence |
|---|---|
| Only 4 runners get selection | `GRAPH_RUNNERS` in `graph.ts` is `bun`, `vitest`, `jest`, `node-test`. For any other runner `selectAffectedSync` returns `everything("Imports are not traced for …")`. The Python parsing in `extractImports` is reached only through `collectShardClosure`, which picks the files shipped to a Firecracker or Cloudflare sandbox. It never selects tests. |
| Cache keyed on the whole repo | `computeKey` in `cache.ts` hashes `snapshotHash`. `computeSnapshotHash` in `fingerprint.ts` hashes every file in the revision. Any edit changes every shard's key. Cross-revision skipping comes only from `selectAffectedTests`. |

Three facts shape the design:

1. **No tracer exists** anywhere in the code, and `strace` is not installed on every host.
2. **The Firecracker guest gets a static file set** on repos over 250 files (`collectShardClosure`), and `SUPPORT.md` lists only the Bun VM as live. Tracing only inside the VM would cover almost nothing today. Process and namespace mode, where every runner works, come first.
3. **The cache key is a shard's exact file list.** Shard balancing decision 2 keeps partitions frozen, which is what lets per-shard input keys hit.

## 2. Recording: what the tracer sees

Each shard command is wrapped:

```
strace -f --seccomp-bpf -qq -e trace=%file,%desc -e signal=none -o <shard>.trace -- <cmd>
```

`--seccomp-bpf` stops the traced process only on the listed syscalls, so the cost stays close to that of the file syscalls themselves. ptrace sees raw syscalls, so statically linked binaries (Go, Zig) are covered, unlike an `LD_PRELOAD` shim.

The parser reduces the log to a **trace** with three sets, each limited to paths inside the revision:

| Set | From | Why |
|---|---|---|
| **read** | successful `open`/`openat`/`openat2` without write intent, `stat` family, `access`/`faccessat2`, `readlink`, `execve` | The content the test depended on. A `stat` counts as a read, because cargo and make decide what to rebuild from it. |
| **probed** | the same calls failing with `ENOENT` or `ENOTDIR` | Module resolution looks for files that are not there. Adding `src/a.ts` next to `src/a/index.ts` changes what an import resolves to, with no existing file changing. |
| **listed** | `open` with `O_DIRECTORY` followed by `getdents64` | Globs and test discovery. A new file in a listed directory can be picked up. |

Left out:

- paths outside the revision. The existing `linked` fingerprint already covers linked folders such as `node_modules`.
- paths the shard created or wrote itself (`O_CREAT`, `O_WRONLY`, `O_RDWR`, `O_TRUNC`, rename and unlink targets).
- tool caches: `.git`, `.testfaf`, `__pycache__`, and the `TOOL_CACHES` names in `fingerprint.ts`.

Relative paths are resolved against the cwd that each pid had at the time of the call. The parser follows `chdir`, `fchdir` and `clone`.

**When strace is missing**, or `TESTFAF_TRACE=off`, nothing is recorded. Selection then behaves exactly as it does today.

## 3. Storing: the trace manifest

A new `traces` table, one row per (workspace, runner, test file):

```
traces(workspace_id, runner, test_file, manifest_json, revision_id, recorded_at,
       PRIMARY KEY (workspace_id, runner, test_file))
```

`manifest_json` is `{ read: {path: sha256}, probed: [path], listed: {dir: sha256-of-sorted-names} }`.

- **One shard, many files.** A shard runs all its files in one process tree, so its reads cannot be split per file. Every file in the shard is given the whole shard's manifest. That over-selects, but never under-selects. With one file per shard, which is the common case when files ≤ cores, it is exact.
- **Rows are written from every shard that ran**, pass or fail. A failing test's inputs are still its inputs. A shard that timed out, was killed, or whose trace could not be parsed writes nothing and deletes the old rows for its files.
- **The manifest proves itself.** It stores content hashes, not a revision pointer, so it can be checked against any revision without the chain of green revisions being intact.
- Keyed on `workspace_id` for now. Once shard balancing's `repoId` lands (#31), the key moves to `repoId` so traces survive re-uploads.

## 4. Selecting: `affected` with traces

Order of checks for one suite, given `changedFiles` from `changesSinceGreen`:

1. **Nothing changed** → nothing runs, as today.
2. **A full-run file changed** → every test runs. See §5.
3. **For each test file:**
   - no manifest row → fall back. For the 4 JS runners that means the static graph. For the rest, the test runs.
   - the test file itself changed → it runs.
   - any `read` path whose hash differs in this revision, or is gone → it runs.
   - any `probed` path that now exists → it runs.
   - any `listed` directory whose entry names differ → it runs.
   - otherwise it is skipped.

Hashing is limited to the paths named in manifests. It reuses the `parseCache` idea of keying on `dev:ino:size:mtime`, since revision files are hardlinked and immutable. Most paths are hashed once per revision.

`selection.coverage` gets one new value, `traced`: some tests were skipped on trace evidence. `graph` keeps meaning the static graph decided.

The static graph stays for **cold start**: tests that have never been traced, new test files, and hosts without strace. After one traced run those tests move to traces.

## 5. Full-run files

Some changes reach every test in ways a trace cannot see: dependencies installed outside the run, build settings, schema state set up before the tests start. A changed path matching any of these runs the whole suite. It is one built-in list in `src/services/invalidators.ts`, with no user config file, and it replaces `GLOBAL_INVALIDATORS`:

| Kind | Patterns |
|---|---|
| Lockfiles | `bun.lock`, `bun.lockb`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `pdm.lock`, `Gemfile.lock`, `composer.lock`, `packages.lock.json`, `gradle.lockfile`, `*.lockfile`, `flake.lock` |
| Manifests | `package.json`, `pnpm-workspace.yaml`, `Cargo.toml`, `go.mod`, `go.work`, `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements*.txt`, `Pipfile`, `Gemfile`, `*.gemspec`, `composer.json`, `pom.xml`, `build.gradle(.kts)`, `settings.gradle(.kts)`, `gradle.properties`, `*.csproj`, `*.fsproj`, `Directory.Build.props`, `CMakeLists.txt`, `*.cmake`, `build.zig`, `build.zig.zon` |
| Configs | `tsconfig*.json`, `jsconfig.json`, the existing `CONFIG_FILE` pattern (`*.config.*`, `vitest.workspace.*`, `bunfig.toml`, rc files), `pytest.ini`, `tox.ini`, `conftest.py` at the repo root, `.env*`, `Dockerfile*`, `docker-compose*.y(a)ml`, `compose*.y(a)ml`, `Makefile`, `.tool-versions`, `.nvmrc`, `rust-toolchain(.toml)` |
| Migrations | any path under a `migrations/` or `migrate/` directory, `*.sql`, `schema.prisma`, `drizzle/**`, `alembic/**` |

Most configs would also appear in traces, since the runner reads them. Listing them anyway costs one full run per config edit and guards against configs read by a process the tracer does not see.

## 6. Per-shard cache keys

The cache moves to two levels, like the Bazel action cache:

1. **Lookup key**: sha256 of `{v:4, linked, runner, sorted files, filter, isolation, allFiles, partition}`. No `snapshotHash`. It names a stored **shard manifest**, which is the union of the trace sets from the shard's last passing run.
2. **Result key**: sha256 of the lookup key plus the manifest's digest *taken on the current revision*. The digest uses the same hashing as §4. A cached result answers only if this key matches.

Editing a file that no test in the shard touched leaves the result key unchanged, so the shard is a cache hit. With no trace for a shard (no strace, or never run), the result key falls back to the lookup key plus `snapshotHash`, which is today's behaviour. Bumping `v` to 4 retires every old key. The table's `INSERT OR REPLACE` stays: `shard_cache` keeps no history.

Full-run files from §5 also go into the result key, hashed whether or not the trace saw them.

## 7. `--explain`

`run_test` takes `explain: true` (MCP, HTTP and `testfaf run --explain` / `testfaf ci --explain`). The response's `selection` then adds:

```ts
tests: Array<{
  file: string;
  selected: boolean;
  why: "no-trace" | "graph" | "changed" | "input-changed" | "probe-appeared" | "dir-changed" | "full-run" | "unchanged";
  detail?: string; // e.g. "read src/money.ts (changed)", "bun.lock changed", "14 traced inputs unchanged"
}>
```

It is off by default, so agents' MCP output stays small. The CLI prints one line per test, grouped by `why`.

## 8. Gaps, stated plainly

- **Outside state is invisible.** Network services, databases started outside the shard, and the clock are not files. A test that reaches the change only through them can be skipped wrongly. The existing escape detection on a later `all` run catches it, and e2e-selection's boundary-suite rules still apply.
- **Daemons the shard did not start are not traced.** A process that is not a descendant of the shard, such as a Gradle or Kotlin daemon left over from an earlier run, can read files unseen. Gradle already runs with `--no-daemon`.
- **io_uring file opens bypass ptrace.** The selection is only as good as the runner's use of ordinary syscalls.
- **Every runner must pass a completeness check before its traces are trusted.** An oracle per runner changes a file only that runner's test reads and checks that `affected` picks the test. A runner that fails stays on full runs.
- **One file per shard is what makes traces exact.** Large suites with many files per shard over-select until shard balancing gives stable, smaller shards.

## 9. Delivery

| PR | Scope | Tests |
|---|---|---|
| 1 | This doc, glossary entries, an accurate `SUPPORT.md` | — |
| 2 | `invalidators.ts` (§5) and `explain` / `--explain` (§7) on today's selection | unit tests per pattern kind; `explain` output for graph, full and unchanged runs |
| 3 | strace wrapper and parser (§2) in process and namespace mode, behind `TESTFAF_TRACE=auto\|off`; strace installed in CI | parser tests against recorded logs; integration tests against real strace |
| 4 | `traces` table and trace-based selection (§3, §4) for every runner | pytest and go fixtures that today run in full; added-file probe case; per-runner completeness oracle |
| 5 | Two-level per-shard cache keys (§6) | an unrelated edit hits; an edited input misses; no trace falls back to `snapshotHash` |
| 6 | Tracing inside the Firecracker guest, with trace-driven file shipping replacing `collectShardClosure` | guest integration test |

PRs branch from `main` and are rebased when #31 (shard balancing) or #32 (e2e selection) merges.

## Decisions (2026-12-19)

1. **Tracer:** `strace --seccomp-bpf` as an optional dependency. Without it, selection and caching behave as before. A bundled C tracer and fanotify/eBPF were rejected: the first is more code to own, and the second needs root and misses `ENOENT` probes.
2. **Granularity:** per shard, with stable partitions. Opt-in one-file-per-process learning runs and per-runner plugins were rejected for now.
3. **Backend order:** process and namespace first, Firecracker last (PR 6).
4. **Static graph:** kept for cold start only.
5. **Base:** `main`, rebased as #31 and #32 merge.
6. **Full-run list:** built in, not user-configurable. Rules change through code review.
7. **strace in tests:** installed in CI and on the dev machine. Integration tests run against real strace.
