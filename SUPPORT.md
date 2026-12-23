# `testfaf` Supported Test Suites, Languages & Snapshot Systems

Because every language adapter only needs 4 functions (**detect**, **discover**, **shard command**, **parse counts**) plus a pre-warmed Firecracker rootfs snapshot, `testfaf` supports **35 runners** and **polyglot monorepos** out of the box.

## 1. Languages & Test Runners

| Tier | Ecosystem | Runners | Sharding Strategy | Status |
|---|---|---|---|---|
| **Tier 1** *(Agent core)* | **JS / TS** | `bun`, `vitest`, `jest`, `node-test`, `rstest` | File-level + reverse import graph (the only runners `affected` narrows today) | **Adapter + Firecracker Bun VM live** |
| **Tier 1** *(Agent core)* | **Deno** | `deno` (`deno test`) | File-level; `affected` runs all tests (type-only imports are not traced). Permissions come from the `test` task or `test.permissions` | **Adapter live**; Deno VM next |
| **Tier 1** *(E2E)* | **Browser E2E** | `playwright`, `cypress` ([notes](#cypress)) | File-level + warm Chromium snapshot | **Adapters live**; Chromium VM next |
| **Tier 1** *(E2E)* | **Maestro (web flows)** | `maestro` | File-level; 1 shard when `config.yaml` sets an `executionOrder` | **Adapter live**, `process` isolation only (`namespace` runs as root, where Chrome refuses to start). Needs Maestro, Java 17+ and Chrome, and the app already running. Mobile flows need a device and are not run |
| **Tier 1** *(AI/Backend)* | **Python** | `pytest` | File-level; `affected` runs all tests (runtime tracing proposed) | **Adapter live**; Python/`uv` VM next |
| **Tier 2** *(Systems)* | **Rust** | `cargo-nextest`, `cargo-test` | Native `--partition count:i/n` | **Adapter live**; Rust VM next |
| **Tier 2** *(Backend)* | **Go** | `go-test` | Package-level (`./pkg/...`) | **Adapter live**; Go VM next |
| **Tier 2** *(Enterprise)* | **Java / Kotlin** | `gradle`, `maven` (JUnit/TestNG/Kotest) | `--tests` / `-Dtest=` class sharding; no Kotlin Multiplatform yet | **Adapter live**; warm JVM VM next |
| **Tier 2** *(Native)* | **C / C++** | `ctest` (CMake), `gtest` (GoogleTest) | `-R` regex / `--gtest_filter=` sharding | **Adapter live**; C/C++ VM next |
| **Tier 3** *(Ecosystems)* | **Swift packages** (Linux, Swift 6.0+) | `swift-test` (Swift Testing and XCTest) | File-level `--filter` / `--skip` after one shared build; `affected` runs all tests | **Adapter live**; no VM. Xcode projects are not supported |
| **Tier 3** *(Ecosystems)* | **Zig / .NET / Ruby / PHP** | `zig-test`, `dotnet-test`, `tunit`, `rspec`, `minitest`, `phpunit`, `pest` | Filter / file-level sharding (`minitest` in a Rails app: one shard, Rails parallelizes inside it; `tunit`: one shard, its tests side by side) | **Adapters live**; VMs next |
| **Tier 3** *(Ecosystems)* | **Odin** | `odin-test` | Package-level (one folder per `odin test`); `affected` runs all tests. Collections and `-define:`s come from `ols.json` | **Adapter live**; VM next |
| **Tier 3** *(Ecosystems)* | **Gleam** | `gleam` (gleeunit, unitest, startest; Erlang and JavaScript targets) | None: `gleam test` runs the project's own test program, so every run is the whole suite in one shard; `filter` and `files` cannot narrow it | **Adapter live**; no VM |
| **Tier 3** *(Ecosystems)* | **Roc** (0.1.0 or later) | `roc-test` | None: `roc test` also runs the tests of imported modules, so one shard runs each file in turn and counts each `expect` once | **Adapter live**; VM next |
| **Tier 3** *(Ecosystems)* | **Dart / Flutter** | `dart-test`, `flutter-test` | File-level for Dart; Flutter runs as one shard with `-j` | **Adapters live**; VMs next |
| **Tier 3** *(Ecosystems)* | **MoonBit** | `moonbit` (`moon test`, needs `moon.mod` or `moon.work` in the top folder) | Package-level; runs on the module's `preferred_target`, else moon's default backend | **Adapter live**; VM next |
| **Tier 3** *(Ecosystems)* | **Elixir** | `exunit` (`mix test`) | File-level, umbrellas under `apps/` included; `affected` runs all tests | **Adapter live**; VM next |
| **Tier 3** *(Ecosystems)* | **Mojo** | `mojo` (`TestSuite` files, each run with `mojo run`) | File-level; `affected` runs all tests | **Adapter live** |
| **Tier 3** *(Ecosystems)* | **Lean 4** | `lean` (Lake, needs a lakefile in the top folder) | File-level, each file checked with `lake lean`; one shard with `lake test` when the lakefile names a test driver. `affected` runs all tests; `filter` is refused | **Adapter live** |
| **Tier 3** *(Ecosystems)* | **Blood** | `blood-test` (`blood test`, needs `package.blood` or `workspace.blood` in the top folder) | One shard; `affected` runs all tests; `filter` matches part of a test name (`-k`) | **Adapter live** (tested with Blood 0.0.19, a pre-alpha) |

**Lean** has no test runner, so a test file passes when Lean accepts it: every `#guard`, `#guard_msgs` and proof in it holds, and its `main`, if any, exits with 0. Test files are those in a `test`, `tests` or `…Test(s)` folder, or named like `FooTest.lean`. Counts are files, not theorems. A file that uses `sorry` counts as **skipped**, because Lean only warns about it but nothing was proved; to make it fail, set `warningAsError` in your lakefile. A `sorry` in the library a test imports is not counted. Run `lake build` before the upload: packages in `.lake/packages` are linked, not copied, so one that is not built yet is built in your own folder.

**Blood** runs in its default dev mode. On Linux, 0.0.19 fails to link tests with GNU `ld` ("TLS definition … mismatches non-TLS reference", [anomalyco/blood#59](https://github.com/anomalyco/blood/issues/59)): install `lld`, or on x86-64 start testfaf with `BLOOD_DEV_BACKEND=x64`. Picking a file also runs the tests that call its code. A test that does not compile or link counts as failed.

**Storybook** stories run under the `vitest` runner, through [`@storybook/addon-vitest`](https://storybook.js.org/docs/writing-tests/integrations/vitest-addon) (tested with Storybook 10 and 11; it needs a Vite builder). testfaf finds them from the `stories` globs in your Storybook config when the root vitest config, or a project config it names, uses the addon's plugin. The machine that runs the shards needs the Playwright browser installed (`npx playwright install chromium`). The older `@storybook/test-runner`, which needs a running Storybook, is not supported.

## 2. Polyglot Monorepo Detection (Live)

Real repos (e.g., **PostHog**, **Cal.com**, **Next.js**) mix multiple runners in one repo. `upload_test` returns every suite found in `detected.suites[]`, and `run_test` accepts `runner: "<kind>"` to target any discovered suite cleanly.

### Cypress

E2E and component tests run in one `cypress` suite, found from a `cypress.config.*` in the top folder (Cypress 10 or later).

- **Specs** come from the `specPattern` and `excludeSpecPattern` written in the config, or Cypress' defaults. A pattern built by code is not read; the suite's `reason` then says the default is used.
- **The Cypress binary** is a separate download. Run `npx cypress install` on the machine that runs the tests, as the same user (or set `CYPRESS_CACHE_FOLDER` for both). Linux also needs Xvfb, unless `DISPLAY` is set. The Firecracker and Cloudflare images have neither.
- **The app under test:** testfaf does not start it. Start it first (all shards share it), or start one per shard in `setupNodeEvents` on a port of its own, e.g. `4000 + Number(process.env.TESTFAF_SHARD_INDEX ?? 0)`, and set `baseUrl` to match.
- **Screenshots, videos and downloads** go to a folder that is deleted after the shard. Read downloads from `Cypress.config("downloadsFolder")`, not `cypress/downloads`.
- **`filter`** fails the suite: Cypress cannot pick tests by name. Pass spec files instead.

## 3. Stateful Service & Environment Snapshots (Roadmap)

The biggest real-world speedup comes from baking stateful dependencies into paused Firecracker RAM snapshots so every shard restores warm services in ~15–30ms:

- **Databases:** Postgres, SQLite, MySQL, Redis, ClickHouse, MongoDB
- **Browsers:** Headless Chromium / WebKit / Firefox (for Playwright)
- **Warm Daemons & Caches:** Gradle/JVM daemon, `node_modules` (`pnpm`/`bun`), Python `.venv` (`uv`), Rust `target/` + `sccache`, C/C++ `ccache`
