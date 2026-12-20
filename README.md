# testfaf

Give your coding agent a fast, honest test loop. `testfaf` is an open-source, self-hosted MCP server and HTTP API that snapshots your repo once, then runs only the tests an edit can affect, across parallel shards with content-addressed caching, on **your own hardware** (local processes, Linux namespaces, Firecracker KVM microVM snapshots, or your own Cloudflare account). It auto-detects 17 runners across polyglot monorepos, so your agent never has to guess test flags.

## Quickstart: your agent runs tests through testfaf

### 1. Start the server

Requires [Bun](https://bun.sh).

```bash
git clone https://github.com/johnstryder/testfaf.git
cd testfaf
bun install
bun run serve
# [testfaf] listening on http://127.0.0.1:8787 (MCP: /mcp, OpenAPI: /openapi.json, ...)
```

The MCP endpoint is `http://127.0.0.1:8787/mcp` (change it with `--host` / `--port` or `TESTFAF_PORT`). `bunx testfaf serve` and a Docker image are coming; for now, run it from a clone.

**Optional auth:** start the server with `TESTFAF_API_TOKEN=<secret> bun run serve` and every `/mcp` and `/v0/*` request must send `Authorization: Bearer <secret>`. The configs below show how to send it; leave the header out if you didn't set a token.

### 2. Connect your agent

**Claude Code**

```bash
claude mcp add --transport http testfaf http://127.0.0.1:8787/mcp

# with a token:
claude mcp add --transport http testfaf http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $TESTFAF_API_TOKEN"
```

Add `--scope project` to write it to a shared `.mcp.json`, or `--scope user` for every project. Check it with `claude mcp list` (`testfaf: ... ✔ Connected`).

**Cursor**: `.cursor/mcp.json` in your project, or `~/.cursor/mcp.json` for all projects:

```json
{
  "mcpServers": {
    "testfaf": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer ${env:TESTFAF_API_TOKEN}" }
    }
  }
}
```

Drop `headers` if you didn't set a token.

**Codex**: `~/.codex/config.toml` (or `.codex/config.toml` in a trusted project):

```toml
[mcp_servers.testfaf]
url = "http://127.0.0.1:8787/mcp"
# with a token: name the env var that holds it (not the token itself)
bearer_token_env_var = "TESTFAF_API_TOKEN"
```

Any other MCP client works the same way: point a Streamable HTTP server at `http://127.0.0.1:8787/mcp`.

### 3. The agent loop

Your agent gets four tools: `upload_test`, `modify_test`, `run_test`, and `send_code_diff`. A typical session:

```jsonc
// 1. upload_test: snapshot the repo once; save the workspaceId
{ "name": "my-app", "sourceDir": "/abs/path/to/repo" }
// → { "workspaceId": "ws_22a3f714076a", "revisionId": "rev_d7a0…", "detected": { "kind": "bun", "testFiles": [...] } }

// 2. send_code_diff: after each edit, send `git diff`; only the affected tests run
{ "workspaceId": "ws_22a3f714076a", "diff": "diff --git a/src/add.ts b/src/add.ts\n…" }
// → { "revisionId": "rev_7b36…", "ok": true, "run": { "selection": { "coverage": "graph", ... }, ... } }

// 3. run_test: the full suite as the final gate before finishing
{ "workspaceId": "ws_22a3f714076a", "mode": "all" }
// → { "ok": true, "suites": [{ "runner": "bun", "ok": true, ... }] }
```

To make your agent follow this loop, add [AGENT.md](./AGENT.md) to its instructions (`AGENTS.md`, `CLAUDE.md`, or a skill). It covers every payload, how tests are selected, escapes, and how to read failures.

To check the endpoint by hand:

```bash
curl -s http://127.0.0.1:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Development

```bash
bun install
bun run typecheck
bun test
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

## API & MCP Reference

- `POST /v0/upload_test` — snapshot inline `files`, `sourceDir`, or `gitUrl`; auto-detects **all** suites in polyglot monorepos across **17 runners** (`bun`, `vitest`, `playwright`, `jest`, `node-test`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`, `gradle`, `maven`, `ctest`, `gtest`, `zig-test`, `dotnet-test`, `rspec`, `phpunit`).
- `POST /v0/modify_test` — fork an immutable revision with updated `files`, `deletePaths`, or unified git `patch` (works for both app code and tests).
- `POST /v0/run_test` — execute `all`, `affected` (reverse import-graph selection, plus boundary tests that reach the code over the network), or explicit `files` across parallel shards with content-addressed SQLite shard caching and pluggable isolation (`process`, `namespace`, `firecracker`).
- `POST /v0/send_code_diff` — apply a unified git `diff` onto a new revision and run the tests it can affect (`affected` by default, or `all`), in one call. Returns the new `revisionId` plus the full `run` result.
- `POST /mcp` — Streamable HTTP JSON-RPC MCP endpoint exposing `upload_test`, `modify_test`, `run_test`, and `send_code_diff`. Speaks MCP `2026-07-28` (stateless, `server/discover`) and still accepts `initialize` from `2025-03-26`, `2025-06-18` and `2025-11-25` clients. JSON responses only, so `GET`/`DELETE /mcp` return `405`.
- `GET /health` & `GET /openapi.json`.

See [AGENT.md](./AGENT.md) for the full agent guide, [SUPPORT.md](./SUPPORT.md) for the full language & snapshot matrix, and [BENCHMARKS.md](./BENCHMARKS.md) for real 56-core `r630` + Firecracker KVM numbers.

## Open-Source (`testfaf`) vs. Hosted (`testfaf.dev`)

`testfaf` and `testfaf.dev` are two separate projects with a strict boundary:

- **`testfaf` (this repository)** is the standalone open-source tool for running test suites fast on your own hardware (laptop, bare-metal Linux server, self-hosted CI, or your own Cloudflare account). It contains no multi-tenant SaaS, billing, or hosted control-plane code.
- **`testfaf.dev`** is a separate managed hosted service maintained outside this repository.

## License

MIT
