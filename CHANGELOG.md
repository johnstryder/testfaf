# Changelog

All notable changes to testfaf are recorded in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0]

The first release.

### Added

- **Test execution API and MCP server** built on Effect v4, TypeScript and Bun: `POST /v0/upload_test`, `POST /v0/modify_test`, `POST /v0/run_test`, `GET /health`, `GET /openapi.json`, and a Streamable HTTP JSON-RPC MCP endpoint at `POST /mcp`.
- Immutable revisions: every edit forks a new revision as a hardlink/reflink clone, and the base is never touched.
- Sharded runs in `all`, `affected` (reverse import-graph selection) and explicit `files` modes, with a content-addressed SQLite shard cache.
- Pluggable isolation backends: `process`, `namespace` (Linux PID/mount namespaces) and `firecracker` (KVM microVM RAM snapshots).
- Language adapters for 35 runners: `bun`, `vitest`, `jest`, `node-test`, `playwright`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`, `gradle`, `maven`, `ctest`, `gtest`, `zig-test`, `dotnet-test`, `rspec`, `phpunit`, `cypress`, `minitest`, `deno`, `odin-test`, `gleam`, `roc-test`, `dart-test`, `flutter-test`, `moonbit`, `swift-test`, `exunit`, `mojo`, `maestro`, `pest`, `rstest`, `tunit`, `lean` and `blood-test`.
- `minitest` runner for Ruby: `bin/rails test` in Rails apps (system tests left out, one shard because the tests share a database), and file-level sharding everywhere else.
- Dart (`dart-test`) and Flutter (`flutter-test`) adapters for the package in the top folder. Packages are resolved once per revision. Dart shards by file; Flutter runs as one shard with `-j`.
- `moonbit` runner (`moon test`): sharded by package, for single modules and `moon.work` workspaces.
- `exunit` runner for Elixir (`mix test`): sharded by file, with umbrella apps, doctests and properties. Each revision is compiled once. Needs a `mix.exs` in the top folder, and `deps/` fetched before the upload.
- `pest` runner for PHP projects that use Pest, whose tests `phpunit` refuses to load. It also runs the project's PHPUnit classes, and takes its test files from the test suites in `phpunit.xml`.
- Polyglot monorepo detection: `upload_test` reports every suite found in `detected.suites[]`.
- `swift-test` runner for Swift packages on Linux, covering Swift Testing and XCTest. The package is built once per revision, and every test runs in exactly one shard.
- Multi-language benchmark harness (`bun run bench:langs`) and recorded results in `BENCHMARKS.md`.
- `cloudflare` isolation backend and Worker (`deploy/cloudflare/`), for running shards in your own Cloudflare account.
- Optional bearer auth on `/v0/*` and `/mcp` via `TESTFAF_API_TOKEN`.
- Workspace management (`GET /v0/workspaces`, `GET /v0/workspaces/:id`, `DELETE /v0/workspaces/:id`) and workspace garbage collection.
- An import-graph cache, and a CI workflow that type-checks and tests every push and pull request.
- Cloudflare: shards pinned to warm container slots.
- `testfaf ci` command and a GitHub Action (`action.yml`) that upload a checked-out working tree to your own testfaf server (or, with no `url`, to one the Action starts inside the runner), run it across shards, and write Job Summaries and failure annotations.
- `send_code_diff` (`POST /v0/send_code_diff` and an MCP tool): applies a unified diff onto a new revision and runs the tests it can affect, in one call. ([#13](https://github.com/johnstryder/testfaf/pull/13))
- `mutate_diff` (`POST /v0/mutate_diff` and an MCP tool): mutates only the JS/TS lines a revision changed, runs the suite against each mutant, and returns the mutation score and the mutants that survived. ([#44](https://github.com/johnstryder/testfaf/pull/44))
- `run_test` responses carry `selection: { coverage, reason }`, which says how the run chose its tests. ([#14](https://github.com/johnstryder/testfaf/pull/14))
- `all` and `affected` runs cover every detected suite, not only the primary one, and report each in `suites[]`. ([#15](https://github.com/johnstryder/testfaf/pull/15))
- Every `run_test` suite is logged to a `runs` table. A failing unfiltered `all` run reports test files that a green `affected` run of the same revision skipped, as `suites[].escape`. ([#20](https://github.com/johnstryder/testfaf/pull/20))
- Property-based oracles in `oracles/` (`bun run test:oracles`) for affected-mode selection, the cache, edits, C++ runs and runs in which no test ran.
- Docs: `AGENT.md` (setup guide for coding agents), `SUPPORT.md` (language and snapshot matrix), `docs/GLOSSARY.md`, and design explorations in `docs/explore/` (flake quarantine, shard balancing, E2E selection, fail-before/pass-after, test weakening). ([#16](https://github.com/johnstryder/testfaf/pull/16), [#17](https://github.com/johnstryder/testfaf/pull/17), [#18](https://github.com/johnstryder/testfaf/pull/18), [#19](https://github.com/johnstryder/testfaf/pull/19), [#21](https://github.com/johnstryder/testfaf/pull/21))
- Contributor docs: `CONTRIBUTING.md`, this changelog, issue and pull request templates, `CODE_OF_CONDUCT.md` and `SECURITY.md`.
- Roc: the `roc-test` runner runs the `expect`s in `.roc` files (Roc 0.1.0 or later) and counts a module that several files import once.

- Storybook stories run as tests under the `vitest` runner when the project uses `@storybook/addon-vitest`: discovery from the Storybook config, sharding, `affected` and per-test results.
- `run_test` reports `failedTests`, the ids of the tests that failed, on the run and on each suite. vitest and pytest now write per-test results to `shards[].tests` too, as bun already did, so they show up there as well.
- `rstest` runner ([Rstest](https://rstest.rs), `@rstest/core` 0.9 or later): detection, per-test results and `affected` selection. Sharded by test file from Rstest 0.12, which can match a file exactly; older versions run as one shard.
- `blood-test` runner for [Blood](https://blood-lang.org) (`blood test`), for packages and workspaces with their manifest in the top folder. Runs as one shard. A test that does not compile or link counts as failed.
- `lean` runner for Lean 4 projects built with Lake. `lake test` runs once when the lakefile names a test driver; otherwise each test file is checked with `lake lean`, sharded by file, and its `main` is run if it has one. A file that uses `sorry` counts as skipped. Each revision has its own `.lake/build`, and links the packages in `.lake/packages`.
- `mojo` runner: `test_*.mojo` and `*_test.mojo` files, each run with `mojo run`, sharded by file. It uses the Mojo in the project's `.pixi` or `.venv` before one on `PATH`, and the import folders its pixi tasks pass with `-I`. A `.pixi` folder is now linked into revisions, as `.venv` is.
- `cypress` runner: end-to-end and component tests from `cypress.config.*`, sharded by spec file, without Cypress Cloud.
- `deno` runner: Deno's built-in `deno test`, sharded by test file, with the flags and permissions of the project's own `test` task or `test.permissions`.
- `odin-test` runner for Odin (`odin test`). A package with an `@(test)` procedure is what gets sharded, and `filter` takes exact test names, as `ODIN_TEST_NAMES` does.
- `gleam` runner: detects `gleam.toml` and runs `gleam test` on the target it names, as one shard, in a build folder of its own. Counts are read from gleeunit, unitest and startest.
- Registry metadata: `server.json` (MCP Registry), `glama.json`, `llms-install.md`, and a Claude Code plugin (`.claude-plugin/`) with a `testfaf` skill.
- `maestro` runner: runs the web flows in `.maestro/` in headless Chromium, following the `flows` patterns, tags and `executionOrder` in `config.yaml`. Mobile flows need a device and are not run. The app the flows open has to be running already.
- `tunit` runner for .NET projects that use TUnit, which `dotnet test --filter` cannot run: it failed on .NET 10, and ran every test in every shard before that. TUnit runs in one shard and spreads its tests over the cores itself.

### Changed

- Releases publish to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers) instead of an `NPM_TOKEN` secret, the Docker image is published only when the tag matches `package.json`, and pull requests that touch the packaging dry-run the npm package and both image platforms.
- The README lists minimum versions: Bun 1.3, and for `firecracker` isolation Firecracker 1.17 (or 1.16.2) and guest kernel 5.18. It also corrects the Firecracker file paths, the tool count, and speed and cost claims.
- The project was renamed from snaptest to testfaf.
- The README and `AGENTS.md` set out the boundary between open-source testfaf and the separate hosted testfaf.dev. ([#10](https://github.com/johnstryder/testfaf/pull/10))
- Cloudflare: each shard now takes one container exec, and an optional small Bun-only image (`TESTFAF_CF_IMAGE=bun`) cuts cold starts.
- A runner that is not installed fails its shard with exit code 127 instead of failing the request with a 500. ([#15](https://github.com/johnstryder/testfaf/pull/15))

### Security

If you ran testfaf from a checkout before 0.1.0, these can need a change on your side:

- On `/v0/*` and `/mcp`, a server without a token refuses requests from web pages on other sites, and requests to a `Host` name it does not know. A web page could run code through `/v0` before. To reach such a server by name, set `TESTFAF_ALLOWED_HOSTS` or use a token. `TESTFAF_MCP_ALLOWED_ORIGINS` lifts the check for the origins you list. ([#162](https://github.com/johnstryder/testfaf/pull/162))
- A server that listens beyond its own machine, as in Docker, refuses `sourceDir` unless the folder is inside `TESTFAF_SOURCE_ROOTS`, and refuses local paths in `gitUrl`. Patches with links that lead outside the project are refused, and such links are removed from cloned repos. When you upload or edit through `/v0`, a refused path, patch or URL now gets a 400 that says why. ([#163](https://github.com/johnstryder/testfaf/pull/163))
- Under `process` and `namespace` isolation, tests no longer get the server's whole environment. Name the extra variables they need in `TESTFAF_PASS_ENV`. The GitHub Action's local mode still passes everything except testfaf's own two tokens. ([#166](https://github.com/johnstryder/testfaf/pull/166))
- Firecracker: rebuild `rootfs.ext4` with `bash scripts/build-firecracker-rootfs.sh`. Firecracker 1.16.2+ (1.16 line) or 1.17.0+ is now required. Its seccomp filters are on, and a test can no longer report a false result through the guest runner's socket. ([#168](https://github.com/johnstryder/testfaf/pull/168))
- Run requests refuse file names outside the workspace or starting with `-`. `shards`, `timeoutMs`, `maxMutants` and `concurrency` must be whole numbers of at least 1, and a timeout can be at most one day. ([#169](https://github.com/johnstryder/testfaf/pull/169))
- `testfaf ci`: line breaks in values from the server can no longer set step outputs, test logs can no longer break out of their block in the job summary, and the printed report can no longer issue workflow commands. `--json` output is not covered. The GitHub Action uses a fixed Bun version, 1.5.0. ([#170](https://github.com/johnstryder/testfaf/pull/170))
- Cloudflare: the Worker needs `SANDBOX_TOKEN`, runs tests as a non-root user, cleans warm slots between runs, and no longer has `/v0/bench`. `TESTFAF_CF_SANDBOX_URL` must be `https://`, except on localhost. When you update, push the images and deploy the Worker together. ([#171](https://github.com/johnstryder/testfaf/pull/171))

### Fixed

- `rstest`: tests that a custom `include` names, and in-source tests (`includeSource`), were silently left out, so a run could be green while they failed. Both now run, and `exclude` is followed. So are the `test` script's `-c`, `--include`, `--exclude`, `--root` and `--project`, also in scripts it runs through `npm run`, `run-s`, `run-p` or `npm-run-all`. A config that computes its patterns is left to rstest itself, in one shard. A `test` script that runs rstest more than once with different flags, or gives it a flag with a shell variable, is never green, as testfaf cannot run all of it. Earlier `rstest` passes, and revisions they marked green, are not reused.
- **PHPUnit before 10.4, and Pest 2 before 2.21,** ran only the first file of each shard and still passed, so failures in the other files went unseen. Every file now runs once. `phpunit` and `pest` passes cached before this fix, and revisions they marked green, are not reused. `phpunit` counts now include errors, skipped and incomplete tests.
- On PHPUnit 12 and later, a name filter that matches nothing in one shard no longer fails the run.
- vitest runs each test file in one shard only. It matches the files on its command line as substrings, so the shard given `a.test.ts` also ran `src/a.test.ts`, which inflated counts and could put a failure on the wrong shard. Naming a file in `files` mode now runs just that file too.
- Kotest projects run under `gradle` and `maven`: every spec class in a file is run once, and no shard fails because its files hold only helpers. For every Gradle and Maven project, shards now build in separate copies instead of one shared folder, counts are exact without any test logging set up, and a run with a name filter uses one shard, so no test runs twice. Kotlin Multiplatform projects (`jvmTest`, `commonTest`) are not supported yet.
- A filtered `bun` run is no longer red when `FORCE_COLOR` makes bun color its output.
- Fail-before says why a test file did not load when the error is not a plain `error:` line (such as the `SyntaxError` for a missing export), when bun colors its output, and on bun 1.5.
- vitest runs with `--maxWorkers=1` inside a shard, cargo-nextest shards from a lockless archive, and Playwright gets the right detection priority.
- **Affected mode** no longer skips tests a change can break. ([#2](https://github.com/johnstryder/testfaf/pull/2)) In detail:
  - It runs everything when it cannot see a config file or an import it could not parse.
  - It compares with the last green run per runner.
  - It is green only when an unfiltered run proves it.
- **Cache**: it no longer reports old passes, and separate uploads no longer share files. Unreadable linked folders skip the cache instead of failing the run.
- **Edits**:
  - A `modify_test` through a broken link returns 400 and leaves no revision directory.
  - Tests run against the edited copy of a project's own packages.
  - Project links are followed into heavy folders, and testfaf records where edits land.
  - The runner you chose is kept after an edit.
- **C++**: projects are rebuilt before testing. Runs that crash early, skip the build or reuse a narrower pass now fail.
- **Runs that ran no tests**: a run in which no test ran is not green. Outputs from dotnet, phpunit and Playwright in which nothing ran count no tests.
- **CI**: test output can no longer issue GitHub Actions workflow commands, and the API token is passed through the environment.

[Unreleased]: https://github.com/johnstryder/testfaf/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/johnstryder/testfaf/commits/v0.1.0
