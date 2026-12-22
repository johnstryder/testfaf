# `testfaf` Supported Test Suites, Languages & Snapshot Systems

Because every language adapter only needs 4 functions (**detect**, **discover**, **shard command**, **parse counts**) plus a pre-warmed Firecracker rootfs snapshot, `testfaf` supports **17 runners** and **polyglot monorepos** out of the box.

## 1. Languages & Test Runners

| Tier | Ecosystem | Runners | Sharding Strategy | Status |
|---|---|---|---|---|
| **Tier 1** *(Agent core)* | **JS / TS** | `bun`, `vitest`, `jest`, `node-test` | File-level + reverse import graph (the only runners `affected` narrows today) | **Adapter + Firecracker Bun VM live** |
| **Tier 1** *(E2E)* | **Browser E2E** | `playwright` | File-level + warm Chromium snapshot | **Adapter live**; Chromium VM next |
| **Tier 1** *(AI/Backend)* | **Python** | `pytest` | File-level; `affected` runs all tests (runtime tracing proposed) | **Adapter live**; Python/`uv` VM next |
| **Tier 2** *(Systems)* | **Rust** | `cargo-nextest`, `cargo-test` | Native `--partition count:i/n` | **Adapter live**; Rust VM next |
| **Tier 2** *(Backend)* | **Go** | `go-test` | Package-level (`./pkg/...`) | **Adapter live**; Go VM next |
| **Tier 2** *(Enterprise)* | **Java / Kotlin** | `gradle`, `maven` (JUnit/TestNG) | `--tests` / `-Dtest=` class sharding | **Adapter live**; warm JVM VM next |
| **Tier 2** *(Native)* | **C / C++** | `ctest` (CMake), `gtest` (GoogleTest) | `-R` regex / `--gtest_filter=` sharding | **Adapter live**; C/C++ VM next |
| **Tier 3** *(Ecosystems)* | **Zig / .NET / Ruby / PHP** | `zig-test`, `dotnet-test`, `rspec`, `phpunit` | Filter / file-level sharding | **Adapters live**; VMs next |
| **Tier 3** *(Ecosystems)* | **Mojo** | `mojo` (`TestSuite` files, each run with `mojo run`) | File-level; `affected` runs all tests | **Adapter live** |

## 2. Polyglot Monorepo Detection (Live)

Real repos (e.g., **PostHog**, **Cal.com**, **Next.js**) mix multiple runners in one repo. `upload_test` returns every suite found in `detected.suites[]`, and `run_test` accepts `runner: "<kind>"` to target any discovered suite cleanly.

## 3. Stateful Service & Environment Snapshots (Roadmap)

The biggest real-world speedup comes from baking stateful dependencies into paused Firecracker RAM snapshots so every shard restores warm services in ~15–30ms:

- **Databases:** Postgres, SQLite, MySQL, Redis, ClickHouse, MongoDB
- **Browsers:** Headless Chromium / WebKit / Firefox (for Playwright)
- **Warm Daemons & Caches:** Gradle/JVM daemon, `node_modules` (`pnpm`/`bun`), Python `.venv` (`uv`), Rust `target/` + `sccache`, C/C++ `ccache`
