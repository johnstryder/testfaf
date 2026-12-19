# testfaf

Open-source, self-hosted sharded & snapshot-cached test execution API and MCP server — run test suites fast on **your own hardware** with **Effect v4 + TypeScript (Bun)**, **Firecracker KVM microVM snapshots**, Linux namespaces, or your own Cloudflare account.

## Agent API & MCP

- `POST /v0/upload_test` — snapshot inline `files`, `sourceDir`, or `gitUrl`; auto-detects **all** suites in polyglot monorepos across **17 runners** (`bun`, `vitest`, `playwright`, `jest`, `node-test`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`, `gradle`, `maven`, `ctest`, `gtest`, `zig-test`, `dotnet-test`, `rspec`, `phpunit`).
- `POST /v0/modify_test` — fork an immutable revision with updated `files`, `deletePaths`, or unified git `patch` (works for both app code and tests).
- `POST /v0/run_test` — execute `all`, `affected` (reverse import-graph selection), or explicit `files` across parallel shards with content-addressed SQLite shard caching and pluggable isolation (`process`, `namespace`, `firecracker`).
- `POST /v0/send_code_diff` — apply a unified git `diff` onto a new revision and run the tests it can affect (`affected` by default, or `all`), in one call. Returns the new `revisionId` plus the full `run` result.
- `POST /mcp` — Streamable HTTP JSON-RPC MCP endpoint exposing `upload_test`, `modify_test`, `run_test`, and `send_code_diff`.
- `GET /health` & `GET /openapi.json`.

See [AGENT.md](./AGENT.md) for copy-paste coding-agent & MCP instructions, [SUPPORT.md](./SUPPORT.md) for the full language & snapshot matrix, and [BENCHMARKS.md](./BENCHMARKS.md) for real 56-core `r630` + Firecracker KVM numbers.

## Quickstart

```bash
bun install
bun run typecheck
bun test
bun run serve
```

## CI & GitHub Actions

Add `testfaf` to any public or private repository in GitHub Actions with `action.yml`. With no `url`, the Action starts a `testfaf` server inside the runner on `127.0.0.1`, shards across the runner's CPUs, and keeps the shard cache between runs with `actions/cache`, so there is no server to set up:

```yaml
name: Tests
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: johnstryder/testfaf@main
```

To shard across more hardware than one runner, point the Action at your own `testfaf` server (self-hosted, or your own Cloudflare account):

```yaml
      - uses: johnstryder/testfaf@main
        with:
          url: ${{ vars.TESTFAF_URL }}
          token: ${{ secrets.TESTFAF_API_TOKEN }}
          shards: 16
```

In local mode, `shards` defaults to the runner's CPU count, `local-port` (default `8787`) picks the loopback port, and `local-cache: false` turns off the `actions/cache` save and restore. Set `no-cache: true` to skip the shard cache altogether.

Or run the remote CI client directly from any CI provider (GitLab CI, Buildkite, CircleCI, local terminal) against your `testfaf` server:

```bash
TESTFAF_API_TOKEN=... bun run src/cli.ts ci . --url http://127.0.0.1:8787 --shards 16
```

`testfaf ci` uploads the checked-out working tree (respecting `.gitignore`, skipping binaries/symlinks — so private repos need no git tokens on the server), runs tests across parallel shards, writes GitHub Actions Job Summaries & failure annotations automatically, and deletes the temporary workspace while keeping the shard cache warm.

## Isolation Backends

`testfaf` supports 4 pluggable `isolation` backends via a single Effect service (`SandboxBackend`):

| Backend | Best For | Setup |
|---|---|---|
| `cloudflare` | **Scale fast with $0 idle cost** (Cloudflare Sandboxes / Firecracker containers) | Deploy [deploy/cloudflare/](./deploy/cloudflare/) & set `TESTFAF_CF_SANDBOX_URL` |
| `firecracker` | **Sub-200ms bare-metal RAM snapshots** (Linux `/dev/kvm`, zero sudo) | Place `firecracker` + `vmlinux` in `.testfaf/firecracker/` & run `bash scripts/build-firecracker-rootfs.sh` |
| `namespace` | Local Linux PID/mount isolation | Built-in (`unshare`) |
| `process` | Zero-setup local dev & CI | Default |

### Optional Auth & Workspace Lifecycle
- Set `TESTFAF_API_TOKEN=<secret>` to require `Authorization: Bearer <secret>` on `/v0/*` and `/mcp` (`/health` stays public).
- Manage workspaces via `GET /v0/workspaces`, `GET /v0/workspaces/:id`, and `DELETE /v0/workspaces/:id` (cleans SQLite + snapshot disk dirs).

## Open-Source (`testfaf`) vs. Hosted (`testfaf.dev`)

`testfaf` and `testfaf.dev` are two separate projects with a strict boundary:

- **`testfaf` (this repository)** is the standalone open-source tool for running test suites fast on your own hardware (laptop, bare-metal Linux server, self-hosted CI, or your own Cloudflare account). It contains no multi-tenant SaaS, billing, or hosted control-plane code.
- **`testfaf.dev`** is a separate managed hosted service maintained outside this repository.

## License

MIT
