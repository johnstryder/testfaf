# `testfaf` Multi-Language Benchmarks

Real numbers measured on a bare-metal **Dell PowerEdge R630** host (56 vCPU Xeon, 125 GB RAM) using `bun run bench:langs --shards 16 --files 16` (16 test files/packages with 150ms work per file unless noted; 8 for Maven & Playwright).

## Real repositories, full suites (2026-12-19)

Full unit suites of two well-known projects at pinned commits, next to each project's own command.
Hardware: one 12-core / 20-thread desktop CPU (Intel Core i7-12700K), 32 GB RAM, Linux, Node 26, Bun 1.4.
testfaf used `process` isolation and 20 shards. Medians of 3 runs, after one stock warm-up. Reproduce with
`bun run bench:real` ([script](./bench/run-real-repo-benchmarks.ts), [raw results](./bench/results/real-repos-2026-12-19.json),
[write-up](./docs/blog/2026-12-real-repo-benchmarks.md)).

| Repo (runner) | Tests | Stock full suite | testfaf cold | testfaf warm cache | One-file change: stock related mode | One-file change: testfaf `affected` |
|---|---:|---:|---:|---:|---:|---:|
| Vue 3 core `c4718f1` (vitest) | 4,420 | 6.7 s | 10.8 s (1.6x slower) | **165 ms** (41x) | 5.9 s (107 / 185 files) | 10.5 s (ran all) |
| Prettier `505faaa` (jest) | 34,692 | 35.7 s | 38.3 s (1.07x slower) | 6.3 s\* / **189 ms** green (189x) | 1.8 s (3 files, misses regressions) | 38.4 s (ran all) |

- **The warm cache is where testfaf wins.** Asking about a revision that has already passed takes ~200 ms, with full per-shard output.
- **Cold, on one machine, testfaf is slower.** vitest and jest already use every core. Twenty shards means twenty runner processes, each repeating transforms and environment setup.
- **`affected` ran every test on both repos.** The import graph's "named in a config" check is too broad. It matched `src/index.ts` in Vue's `rollup.config.js`, and the word `"ternary"` in Prettier's `eslint.config.js`. Prettier's format tests also load Prettier at runtime, which no static graph can follow. `jest --findRelatedTests` is fast but picks 3 files and misses a real bug planted in the ternary printer, which 33 format tests catch.
- \*Three Prettier integration tests fail under testfaf only: fixture folders named `node_modules` are cloned as symlinks, and Prettier's CLI glob doesn't follow them. Failing shards aren't cached, so 3 of 20 shards rerun. Without those 3 files (1,598 files in `files` mode) the cache answers in 189 ms. testfaf's own file patterns also miss about 190 of jest's tests (`tests/unit/*.js`). See the write-up.
- Before this benchmark, the warm cache missed every shard on pnpm workspaces such as Vue: vitest's `node_modules/.vite` results file changed the dependency fingerprint on every run. That is now fixed.

## 1. All 11 Languages & Runners on the 56-vCPU R630 (11/11 Passing)

| Language / Runner | Auto-Detected | Files / Passed | 1-Shard Baseline | Parallel Sharded | Speedup | Warm Cache |
|---|---|---:|---:|---:|---:|---:|
| **Go (`go test`)** | `go-test` | 16 / 16 | 7,410 ms | **455 ms** (16 shards) | **16.3x** | **1 ms** |
| **C/C++ (`ctest` / CMake)** | `ctest` | 16 / 16 | 2,502 ms | **176 ms** (16 shards) | **14.2x** | **1 ms** |
| **JS/TS (`bun test`)** | `bun` | 16 / 16 | 2,503 ms | **191 ms** (16 shards) | **13.1x** | **3 ms** |
| **Python (`pytest`)** | `pytest` | 16 / 16 | 3,283 ms | **494 ms** (16 shards) | **6.7x** | **1 ms** |
| **TS (`vitest`)** | `vitest` | 16 / 16 | 8,670 ms | **1,348 ms** (16 shards) | **6.4x** | **1 ms** |
| **JS (`jest`)** | `jest` | 16 / 16 | 4,647 ms | **1,405 ms** (16 shards) | **3.3x** | **1 ms** |
| **JS (`node --test`)** | `node-test` | 16 / 16 | 700 ms | **333 ms** (16 shards) | **2.1x** | **1 ms** |
| **Java (`mvn` JUnit 5)** | `maven` | 8 / 8 | 8,409 ms | **4,110 ms** (8 shards) | **2.1x** | **0 ms** |
| **E2E (`playwright` Chromium)** | `playwright` | 8 / 8 | 3,976 ms | **2,855 ms** (8 shards) | **1.4x** | **1 ms** |
| **Rust (`cargo-nextest`)** | `cargo-nextest` | 16 / 16 | 577 ms* | **682 ms** (8 shards) | 0.9x* | **1 ms** |
| **Zig (`zig build test`)** | `zig-test` | 16 / 16 | 17,818 ms (cold compile) | **69 ms** (warm) | — | **0 ms** |

*\*`cargo-nextest` already runs all 16 pre-archived test binaries concurrently across all 56 cores even on 1 shard; multi-shard partitioning pays off once suites span multiple hosts or Firecracker VMs.*

### Key Engineering Findings from Running on 56 Cores
- **Vitest worker explosion fixed:** without `--maxWorkers=1`, 16 shards on a 56-core host spawned 800+ nested Vite worker processes (`6.1s`); capping per-shard workers dropped it to **`1.35s` (6.4x speedup)**.
- **Cargo `target/` lock eliminated:** `cargo nextest archive --archive-file target/nextest.tar.zst` lets parallel Rust shards run lock-free.
- **JVM & Chromium cold starts dominate Java & Playwright:** Java Maven (4.1s) and Playwright Chromium (2.9s) spend ~80% of wall time booting the JVM / headless browser — confirming why **pre-warmed Firecracker RAM snapshots** are the highest-leverage next step.

## 2. Firecracker v1.18.0 KVM MicroVM Snapshots (Dell Precision 3660 workstation, `/dev/kvm`)

| Workload | Isolation | Parallel VMs | Wall Time | Speedup | Cached |
|---|---|---:|---:|---:|---:|
| 16-file Bun suite | Firecracker KVM (`6.1.155+`) | **16 VMs** | **157 ms** | **9.1x** | **0 ms** |
| `cal.com` 16-file sample | Firecracker KVM (`6.1.155+`) | **8 VMs** | **249 ms** | **5.2x** | **17 ms** |
| `next.js` 16-file sample | Firecracker KVM (`6.1.155+`) | **8 VMs** | **208 ms** | **2.6x** | **94 ms** |
| `posthog` 16-file sample | Firecracker KVM (`6.1.155+`) | **8 VMs** | **125 ms** | **3.7x** | **1 ms** |

*(Note: to run Firecracker KVM as a non-root user, grant `/dev/kvm` access via `sudo usermod -aG kvm $USER`, then log in again.)*

## Cloudflare Containers (2026-12-16)

Same 11-language suite (16 files, 4 shards, `process` isolation) run inside one Cloudflare Container
(4 vCPU) via `deploy/cloudflare` (`POST /v0/bench`).

| Suite | Serial | 4-shard | Speedup | Warm cache |
|---|---|---|---|---|
| Go (`go test`) | 1,750 ms | **194 ms** | 9.0x | 0 ms |
| C / C++ (CTest) | 2,470 ms | **630 ms** | 3.9x | 0 ms |
| JS / TS (`bun test`) | 2,468 ms | **625 ms** | 3.95x | 0 ms |
| Python (`pytest`) | 2,763 ms | **802 ms** | 3.45x | 0 ms |
| TypeScript (`vitest`) | 5,983 ms | **2,531 ms** | 2.4x | 1 ms |
| JavaScript (`jest`) | 3,693 ms | **1,493 ms** | 2.5x | 1 ms |
| Node.js (`node --test`) | 1,438 ms | **586 ms** | 2.45x | 0 ms |
| Java (Maven JUnit 5) | 3,748 ms | 6,356 ms | 0.6x | 0 ms |
| Browser E2E (Playwright) | 3,782 ms | **3,060 ms** | 1.2x | 0 ms |
| Rust (`cargo-nextest`) | 1,170 ms | 1,234 ms | 0.95x | 0 ms |
| Zig (`zig build test`) | 9,948 ms* | **125 ms** | — | 0 ms |

\* Zig's serial run includes a cold compile, so its speedup is not comparable.
11 / 11 passing. Java is slower sharded on 4 vCPU (one JVM per shard).

### Firecracker inside a Cloudflare Container (nested KVM)

Cloudflare Containers run in their own microVM and expose `/dev/kvm`, so testfaf's Firecracker
backend works there too (Firecracker v1.18.0 nested inside Cloudflare's VM, 16-file Bun suite):

| microVMs | Serial | Sharded | Speedup | Cached |
|---:|---:|---:|---:|---:|
| **4** | 5,547 ms | **1,244 ms** | **4.5x** | 0 ms |
| 8 | 5,055 ms | 1,320 ms | 3.8x | 0 ms |
| 16 | 4,922 ms | 2,168 ms | 2.3x | 1 ms |

4 VMs (one per vCPU) is the sweet spot; more VMs than vCPUs just contend.

### 16 × 1-vCPU Cloudflare Containers (fan-out, `isolation: "cloudflare"`)

Each shard runs in its own warm `standard-2` (1 vCPU) container, pinned by slot
(`TESTFAF_CF_INSTANCE=standard-2`, `TESTFAF_CF_IMAGE=sandbox|bun`), driven from a desktop
client (~150 ms round trip included). Each shard is one container exec: files go in on
stdin, then the test runs. 16-file Bun suite, serial ≈ 2.8 s on one container:

| Image | Cold start (16 containers) | Warm, 5 runs | Warm median | Speedup |
|---|---:|---|---:|---:|
| `sandbox` (all toolchains, ~4 GB) | ~45 s | 730 / 461 / 475 / 476 / 626 ms | **476 ms** | **~5.9x** |
| `bun` (Bun only, 241 MB) | ~9 s | 716 / 577 / 501 / 845 / 550 ms | **577 ms** | ~4.9x |

Before the one-exec change, warm shards spent ~1.1 s on plumbing (1,376 ms total).
Now the in-Worker overhead is ~15–90 ms per shard. Runs right after a deploy are noisy
while containers roll over (occasional 1–3 s outliers).

## Head-to-head (vuejs/core, one agent iteration)

testfaf vs `vitest --changed` vs Blacksmith Testbox vs Depot CI vs CircleCI Smarter Testing on the same change: see [`bench/head-to-head/METHOD.md`](bench/head-to-head/METHOD.md) (`bun run bench:h2h`).

## `mutate_diff` fan-out (2026-12-19, `i7-12700K`, 20 CPUs)

`bun run bench:mutate`: a diff adds 20 small functions to one module, which yields 180 mutants
after the transpiler check. The suite is 8 Bun test files (~20 ms of work each, ~172 ms per whole-suite
run), and 2,000 padding files keep forks honest. Every mutant runs the **whole** suite.

| Isolation | Slots | Mutants | Score | Suite ms / mutant | Fork ms (total) | Wall ms | Wall ms / mutant | Speedup |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| process | 1 | 180 | 0.56 | 172 | 14 | 31,238 | 173.5 | 1.0x |
| process | 4 | 180 | 0.56 | 174 | 22 | 8,038 | 44.7 | 3.9x |
| process | 8 | 180 | 0.56 | 175 | 38 | 4,257 | 23.6 | 7.3x |
| process | 16 | 180 | 0.56 | 177 | 69 | **2,372** | **13.2** | **13.2x** |
| namespace | 1 | 180 | 0.56 | 174 | 14 | 32,671 | 181.5 | 1.0x |
| namespace | 16 | 180 | 0.56 | 179 | 73 | **2,511** | **13.9** | **13.0x** |

- **Fan-out is nearly linear.** Wall time per mutant falls from one suite run (~173 ms) to ~13 ms on 16 slots. Per-mutant suite time barely rises (172 → 177 ms), so the slots do not contend.
- **Forks are not the cost.** One `cloneDirFast` per slot, then a file swap per mutant: 69 ms in all for 180 mutants. With **20,000 files** in the repo, a fresh clone costs 45 ms. Slots spent 728 ms in total, where a fresh fork per mutant would have spent ~8.1 s (180 × 45 ms).
- **The suite is the cost.** Mutant cost is whole-suite cost, so large suites want a smaller `maxMutants` (default 200, sampled evenly over the diff) or narrower `operators`.
- **Firecracker was not measured:** the host has `/dev/kvm` but no `firecracker` binary. Each mutant run goes through `sandbox.execute`, so `isolation: "firecracker"` restores from the warm RAM snapshot (~10–25 ms, §2) per mutant run. Rerun with `--isolation process,namespace,firecracker` on a Firecracker host.

## Shard balancing: log-normal durations & clustered slow files (2026-12-23, `i7-12700K`, 20 CPUs)

The 11-language benchmark above sleeps 150 ms per file with `files == shards` (the **fixture blind spot**), so shard imbalance cannot show up. Two Bun scenarios in [`bench/run-language-benchmarks.ts`](./bench/run-language-benchmarks.ts) generate **200 files across 16 shards** with seeded log-normal per-file durations (`median = 150 ms`, `σ = 1`, `seed = 42` via Mulberry32 + Box-Muller):

- **`bun-lognormal`**: 200 files (`test/mod_001.test.ts` … `test/mod_200.test.ts`) with log-normal durations in draw order.
- **`bun-lognormal-clustered`**: the same seeded durations, with the slowest 10% (20 files) placed under `test/z_e2e/` so they sort lexicographically at the end of the file list after `test/unit/` (modeling a slow `e2e/` directory without triggering Playwright auto-detection).

Each scenario runs three passes on the same `repoId`:
1. **Round-robin** (`noCache: true`, empty `file_durations`): `planShards` deals files round-robin in path order and records per-file timings.
2. **LPT** (`noCache: false`): `planShards` repacks the frozen split with LPT using the learned bucketed durations once idle share exceeds 20% (`maxOverMean > 1.25`).
3. **Warm cache** (`noCache: false`): repeats the LPT split from `shard_cache`.

Reproduce or vary the distribution with:

```bash
bun run bench:langs --only bun-lognormal,bun-lognormal-clustered --shards 16 \
  [--files 200] [--seed 42] [--median-ms 150] [--sigma 1]
```

| Scenario (200 files / 16 shards, `process`) | RR wall | RR max/mean | LPT wall | LPT max/mean | Wall delta | Warm cache |
|---|---:|---:|---:|---:|---:|---:|
| `bun-lognormal` | 4,832 ms | 1.42 | **3,900 ms** | **1.13** | **−19%** | 26 ms |
| `bun-lognormal-clustered` (slowest 10% in `test/z_e2e/`) | 5,200 ms | 1.50 | **3,812 ms** | **1.12** | **−27%** | 18 ms |

- **Tail waste drops by ~70–76%:** `22,239 ms → 6,796 ms` on `bun-lognormal` and `27,434 ms → 6,683 ms` on `bun-lognormal-clustered` (longest single file `floorMs ≈ 1,715 ms`).
- **Deterministic & reproducible:** pass `--seed <n>` to compare different draws or compare round-robin vs. LPT across isolation modes (`--isolation namespace`).

