# testfaf

Open-source, self-hosted sharded & snapshot-cached test execution API and MCP server — run test suites fast on **your own hardware** with **Effect v4 + TypeScript (Bun)**, **Firecracker KVM microVM snapshots**, Linux namespaces, or your own Cloudflare account.

## Agent API & MCP

- `POST /v0/upload_test` — snapshot inline `files`, `sourceDir`, or `gitUrl`; auto-detects **all** suites in polyglot monorepos across **17 runners** (`bun`, `vitest`, `playwright`, `jest`, `node-test`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`, `gradle`, `maven`, `ctest`, `gtest`, `zig-test`, `dotnet-test`, `rspec`, `phpunit`).
- `POST /v0/modify_test` — fork an immutable revision with updated `files`, `deletePaths`, or unified git `patch` (works for both app code and tests).
- `POST /v0/run_test` — execute `all`, `affected` (reverse import-graph selection, plus boundary tests that reach the code over the network), or explicit `files` across parallel shards with content-addressed SQLite shard caching and pluggable isolation (`process`, `namespace`, `firecracker`).
- `POST /v0/send_code_diff` — apply a unified git `diff` onto a new revision and run the tests it can affect (`affected` by default, or `all`), in one call. Returns the new `revisionId` plus the full `run` result.
- `POST /v0/mutate_diff` — mutate only the JS/TS lines a revision changed (relational, equality, arithmetic, logical, literal and statement/return operators), run the whole suite against each mutant in parallel forks of the revision, and return the mutation score plus the surviving mutants per changed hunk. Optional `minScore` gate.
- `POST /mcp` — Streamable HTTP JSON-RPC MCP endpoint exposing `upload_test`, `modify_test`, `run_test`, `send_code_diff`, and `mutate_diff`. Speaks MCP `2026-07-28` (stateless, `server/discover`) and still accepts `initialize` from `2025-03-26`, `2025-06-18` and `2025-11-25` clients. JSON responses only, so `GET`/`DELETE /mcp` return `405`.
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

Attach `testfaf` to any public or private repository in GitHub Actions with `action.yml`:

```yaml
name: Tests
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: johnstryder/testfaf@main
        with:
          url: ${{ vars.TESTFAF_URL }}
          token: ${{ secrets.TESTFAF_API_TOKEN }}
          shards: 16
```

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
- Set `TESTFAF_API_TOKEN=<secret>` to require it on `/v0/*` and `/mcp` (`/health` stays public). Send it as `Authorization: Bearer <secret>` or `X-API-Key: <secret>`, whichever your agent's MCP config supports.
- `/mcp` rejects browser requests whose `Origin` isn't loopback, to block DNS rebinding. Allow more with `TESTFAF_MCP_ALLOWED_ORIGINS=https://a.example,https://b.example` (`*` allows any). Requests with no `Origin` (agents, CLIs) are unaffected.
- Manage workspaces via `GET /v0/workspaces`, `GET /v0/workspaces/:id`, and `DELETE /v0/workspaces/:id` (cleans SQLite + snapshot disk dirs).

## Open-Source (`testfaf`) vs. Hosted (`testfaf.dev`)

`testfaf` and `testfaf.dev` are two separate projects with a strict boundary:

- **`testfaf` (this repository)** is the standalone open-source tool for running test suites fast on your own hardware (laptop, bare-metal Linux server, self-hosted CI, or your own Cloudflare account). It contains no multi-tenant SaaS, billing, or hosted control-plane code.
- **`testfaf.dev`** is a separate managed hosted service maintained outside this repository.

## License

MIT
