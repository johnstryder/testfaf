# testfaf

Give your coding agent a fast, honest test loop. `testfaf` is an open-source, self-hosted MCP server and HTTP API that snapshots your repo once, then runs only the tests an edit can affect, across parallel shards with content-addressed caching, on **your own hardware** (local processes, Linux namespaces, Firecracker KVM microVM snapshots, Kubernetes clusters, or your own Cloudflare account). It auto-detects 35 runners across polyglot monorepos, so your agent never has to guess test flags.

## Quickstart: your agent runs tests through testfaf

### 1. Start the server

Requires [Bun](https://bun.sh) (1.3 or newer):

```bash
bunx testfaf serve
# [testfaf] listening on http://127.0.0.1:8787 (MCP: /mcp, OpenAPI: /openapi.json, ...)
```

The MCP endpoint is `http://127.0.0.1:8787/mcp` (change it with `--host` / `--port` or `TESTFAF_PORT`). See [Install](#install) or [Docker](#docker) for other ways to run the server.

**Optional auth:** start the server with `TESTFAF_API_TOKEN=<secret> bunx testfaf serve` and every `/mcp` and `/v0/*` request must send `Authorization: Bearer <secret>`. The configs below show how to send it; leave the header out if you didn't set a token.

### 2. Connect your agent

**Claude Code**

```bash
claude mcp add --transport http testfaf http://127.0.0.1:8787/mcp

# with a token:
claude mcp add --transport http testfaf http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $TESTFAF_API_TOKEN"
```

Or install the plugin, which registers the server and adds a skill that teaches the loop below (it reads `TESTFAF_URL` and `TESTFAF_API_TOKEN` if you set them):

```bash
claude plugin marketplace add johnstryder/testfaf
claude plugin install testfaf@testfaf
```

Without the plugin, add `--scope project` to write it to a shared `.mcp.json`, or `--scope user` for every project. Check it with `claude mcp list` (`testfaf: ... ✔ Connected`).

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

## Install

`testfaf` runs on [Bun](https://bun.sh) (1.3 or newer); it is not a Node.js package. Run it without installing:

```bash
bunx testfaf serve                                  # start a server on http://127.0.0.1:8787
bunx testfaf ci . --url http://127.0.0.1:8787       # run this directory's tests against it
```

Or install it globally (`bun add -g testfaf`) or as a dev dependency (`bun add -d testfaf`) and call `testfaf` directly. Pin a version with `bunx testfaf@0.1.0`.

## Develop

```bash
bun install
bun run typecheck
bun test
```

Or run the server in Docker: `docker compose up -d` (see [Docker](#docker)).

## Docker

Run the server in one command, no clone needed after an image is published:

```bash
docker run -d --name testfaf -p 127.0.0.1:8787:8787 -v testfaf-data:/data ghcr.io/johnstryder/testfaf:latest
curl http://127.0.0.1:8787/health
```

From a checkout, `docker compose up -d` builds the image and starts it on `http://127.0.0.1:8787` with a named volume for state (see [docker-compose.yml](./docker-compose.yml)). `docker build -t testfaf .` builds it by hand.

The container runs `testfaf serve` as the non-root `bun` user (UID 1000), listens on `0.0.0.0:8787` inside the container, and keeps every workspace snapshot, shard scratch dir and the SQLite database (`testfaf.db`) in the `/data` volume. A host bind mount for `/data` must be writable by UID 1000. Ports are published on loopback in the examples above: **set `TESTFAF_API_TOKEN` before exposing the server on a network**, because anyone who can reach it can run code in it.

### Configuration

| Variable | Default in image | Meaning |
|---|---|---|
| `TESTFAF_API_TOKEN` | *(empty: auth off)* | Require `Authorization: Bearer <token>` on `/v0/*` and `/mcp`. `/health` stays public. |
| `TESTFAF_HOST` | `0.0.0.0` | Listen address inside the container (`127.0.0.1` outside Docker). |
| `TESTFAF_PORT` | `8787` | Listen port inside the container. |
| `TESTFAF_DATA_DIR` | `/data` | Workspaces, snapshots, shard scratch dirs, Firecracker snapshots and `testfaf.db`. |
| `TESTFAF_MAX_CONCURRENCY` | `max(2, CPUs)` | Shards run at once. |
| `TESTFAF_ISOLATION` | `process` | Default isolation when a request gives none: `process`, `namespace`, `firecracker`, `cloudflare`, `kubernetes`. |
| `TESTFAF_ALLOWED_ISOLATIONS` | *(empty: all)* | Optional comma-separated allowlist of isolation modes callers may request (e.g. `kubernetes`). |
| `TESTFAF_TIMEOUT_MS` | `60000` | Default per-shard timeout. |
| `TESTFAF_MAX_FILE_BYTES` | `10485760` | Largest inline file accepted by `upload_test` / `modify_test`. |
| `TESTFAF_FIRECRACKER_BIN`, `_KERNEL`, `_ROOTFS` | files under `/app/.testfaf/firecracker/` if present | Firecracker binary, `vmlinux` and `rootfs.ext4`. |
| `TESTFAF_CF_SANDBOX_URL`, `TESTFAF_CF_SANDBOX_TOKEN`, `TESTFAF_CF_INSTANCE`, `TESTFAF_CF_IMAGE` | *(empty)*, `standard-2`, `sandbox` | Your own Cloudflare sandbox Worker ([deploy/cloudflare/](./deploy/cloudflare/)). |
| `TESTFAF_K8S_NAMESPACE`, `TESTFAF_K8S_IMAGE`, `TESTFAF_K8S_RUNTIME_CLASS`, `TESTFAF_K8S_KUBECONFIG` | auto / `ghcr.io/johnstryder/testfaf:latest` | Ephemeral Pod shard runner on your own Kubernetes cluster ([deploy/kubernetes/](./deploy/kubernetes/)). |

### Toolchains: extend the slim image

The image ships Bun (so the `bun` runner works out of the box), `git` (for `gitUrl` uploads and `patch` / `diff` edits) and `unshare`. Other runners need their toolchain in the image; a missing one fails its shard with exit code 127 and `<cmd> not found`. Add what your suites use with a small Dockerfile of your own:

```dockerfile
FROM ghcr.io/johnstryder/testfaf:latest
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pytest golang-go nodejs \
 && rm -rf /var/lib/apt/lists/*
USER bun
```

Install whatever else you need the same way (`cargo`, a JDK with `gradle` / `maven`, `cmake`, `dotnet`, `ruby`, `php`, a [Swift toolchain](https://www.swift.org/install/linux/), Playwright browsers). Switch back to `USER bun` at the end so the server does not run as root.

### Isolation backends in Docker

- **`process`** works with no extra flags.
- **`namespace`** runs each shard in fresh user and PID namespaces with its own `/proc`, which Docker's default seccomp and AppArmor profiles and its masked `/proc` paths forbid. Start the container with `--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined` (rootless Podman: `--security-opt unmask=ALL`). On Ubuntu 24.04 hosts also allow unprivileged user namespaces: `sysctl kernel.apparmor_restrict_unprivileged_userns=0`.
- **`firecracker`** needs KVM in the container and the guest artifacts, which the image does not include. Build them on the host with `bash scripts/build-firecracker-rootfs.sh` (plus the `firecracker` binary and `vmlinux` in `.testfaf/firecracker/`), then run:

  ```bash
  docker run -d -p 127.0.0.1:8787:8787 -v testfaf-data:/data \
    --device /dev/kvm --group-add "$(stat -c %g /dev/kvm)" \
    -v "$PWD/.testfaf/firecracker:/app/.testfaf/firecracker:ro" \
    ghcr.io/johnstryder/testfaf:latest
  ```

  `GET /health` reports `"firecrackerAvailable": true` once `/dev/kvm`, the binary, the kernel and the rootfs are all found.
- **`cloudflare`** needs only the `TESTFAF_CF_*` variables for your own Worker.
- **`kubernetes`** fans each shard out to an ephemeral Pod in your Kubernetes cluster using in-cluster ServiceAccount auth or a kubeconfig (`deploy/kubernetes/` includes ready-to-apply Kustomize manifests).

## Kubernetes

Deploy `testfaf` onto any Kubernetes cluster with the Kustomize bundle in [deploy/kubernetes/](./deploy/kubernetes/):

```bash
export TESTFAF_API_TOKEN="$(openssl rand -hex 32)"
kubectl create namespace testfaf
kubectl -n testfaf create secret generic testfaf-auth \
  --from-literal=api-token="$TESTFAF_API_TOKEN"
kubectl apply -k deploy/kubernetes
kubectl -n testfaf port-forward svc/testfaf 8787:8787
curl http://127.0.0.1:8787/health
```

The deployment isolates the server (`testfaf` namespace) from shard Pods (`testfaf-shards` namespace with Restricted Pod Security, a deny-all `NetworkPolicy`, `TESTFAF_ALLOWED_ISOLATIONS=kubernetes`, and required `TESTFAF_API_TOKEN` auth). You can also run `testfaf serve` locally with `TESTFAF_ISOLATION=kubernetes` and it will connect via `KUBECONFIG` or `~/.kube/config`. See [deploy/kubernetes/README.md](./deploy/kubernetes/README.md) for setup, custom toolchain images, and all `TESTFAF_K8S_*` options.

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
      - uses: johnstryder/testfaf@v0
```

To shard across more hardware than one runner, point the Action at your own `testfaf` server (self-hosted, or your own Cloudflare account):

```yaml
      - uses: johnstryder/testfaf@v0
        with:
          url: ${{ vars.TESTFAF_URL }}
          token: ${{ secrets.TESTFAF_API_TOKEN }}
          shards: 16
```

In local mode, `shards` defaults to the runner's CPU count, `local-port` (default `8787`) picks the loopback port, and `local-cache: false` turns off the `actions/cache` save and restore. Set `no-cache: true` to skip the shard cache altogether. `@v0` follows the newest stable `0.x` release; pin an exact release (`@v0.1.0`) or a commit SHA if you want upgrades to be explicit (see [Releases](https://github.com/johnstryder/testfaf/releases)).

Or run the remote CI client directly from any CI provider (GitLab CI, Buildkite, CircleCI, local terminal) against your `testfaf` server:

```bash
TESTFAF_API_TOKEN=... bunx testfaf ci . --url http://127.0.0.1:8787 --shards 16
```

`testfaf ci` uploads the checked-out working tree (respecting `.gitignore`, skipping binaries/symlinks — so private repos need no git tokens on the server), runs tests across parallel shards, writes GitHub Actions Job Summaries & failure annotations automatically, and deletes the temporary workspace while keeping the shard cache warm.

## Isolation Backends

`testfaf` supports 5 pluggable `isolation` backends via a single Effect service (`SandboxBackend`):

| Backend | Best For | Setup |
|---|---|---|
| `kubernetes` | **Cluster-wide horizontal sharding** (ephemeral Pod per shard, optional Kata/gVisor) | Apply [deploy/kubernetes/](./deploy/kubernetes/) or point at a kubeconfig (`TESTFAF_ISOLATION=kubernetes`) |
| `cloudflare` | **Scale fast with $0 idle cost** (Cloudflare Sandboxes / Firecracker containers) | Deploy [deploy/cloudflare/](./deploy/cloudflare/) & set `TESTFAF_CF_SANDBOX_URL` |
| `firecracker` | **Sub-200ms bare-metal RAM snapshots** (Linux `/dev/kvm`, zero sudo) | Place `firecracker` + `vmlinux` in `.testfaf/firecracker/` & run `bash scripts/build-firecracker-rootfs.sh` |
| `namespace` | Local Linux PID/mount isolation | Built-in (`unshare`) |
| `process` | Zero-setup local dev & CI | Default |

### Optional Auth & Workspace Lifecycle
- Set `TESTFAF_API_TOKEN=<secret>` to require it on `/v0/*` and `/mcp` (`/health` stays public). Send it as `Authorization: Bearer <secret>` or `X-API-Key: <secret>`, whichever your agent's MCP config supports.
- `/mcp` rejects browser requests whose `Origin` isn't loopback, to block DNS rebinding. Allow more with `TESTFAF_MCP_ALLOWED_ORIGINS=https://a.example,https://b.example` (`*` allows any). Requests with no `Origin` (agents, CLIs) are unaffected.
- Manage workspaces via `GET /v0/workspaces`, `GET /v0/workspaces/:id`, and `DELETE /v0/workspaces/:id` (cleans SQLite + snapshot disk dirs).

## API & MCP Reference

- `POST /v0/upload_test` — snapshot inline `files`, `sourceDir`, or `gitUrl`; auto-detects **all** suites in polyglot monorepos across **35 runners** (`bun`, `vitest`, `playwright`, `cypress`, `maestro` (web flows), `jest`, `node-test`, `rstest`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`, `gradle`, `maven`, `ctest`, `gtest`, `zig-test`, `dotnet-test`, `tunit`, `rspec`, `minitest`, `phpunit`, `pest`, `mojo`, `dart-test`, `flutter-test`, `gleam`, `odin-test`, `deno`, `exunit`, `roc-test`, `moonbit`, `swift-test`, `lean`, `blood-test`).
- `POST /v0/modify_test` — fork an immutable revision with updated `files`, `deletePaths`, or unified git `patch` (works for both app code and tests).
- `POST /v0/run_test` — execute `all`, `affected` (reverse import-graph selection, plus boundary tests that reach the code over the network), or explicit `files` across parallel shards with content-addressed SQLite shard caching and pluggable isolation (`process`, `namespace`, `firecracker`, `cloudflare`, `kubernetes`).
- `POST /v0/send_code_diff` — apply a unified git `diff` onto a new revision and run the tests it can affect (`affected` by default, or `all`), in one call. Returns the new `revisionId` plus the full `run` result.
- `POST /v0/mutate_diff` — mutate only the JS/TS lines a revision changed (relational, equality, arithmetic, logical, literal and statement/return operators), run the whole suite against each mutant in parallel forks of the revision, and return the mutation score plus the surviving mutants per changed hunk. Optional `minScore` gate.
- `POST /mcp` — Streamable HTTP JSON-RPC MCP endpoint exposing `upload_test`, `modify_test`, `run_test`, `send_code_diff`, and `mutate_diff`. Speaks MCP `2026-07-28` (stateless, `server/discover`) and still accepts `initialize` from `2025-03-26`, `2025-06-18` and `2025-11-25` clients. JSON responses only, so `GET`/`DELETE /mcp` return `405`.
- `GET /health` & `GET /openapi.json`.

See [AGENT.md](./AGENT.md) for the full agent guide, [SUPPORT.md](./SUPPORT.md) for the full language & snapshot matrix, and [BENCHMARKS.md](./BENCHMARKS.md) for real 56-vCPU Dell R630 bare-metal + Firecracker KVM numbers.

## Open-Source (`testfaf`) vs. Hosted (`testfaf.dev`)

`testfaf` and `testfaf.dev` are two separate projects with a strict boundary:

- **`testfaf` (this repository)** is the standalone open-source tool for running test suites fast on your own hardware (laptop, bare-metal Linux server, self-hosted CI, or your own Cloudflare account). It contains no multi-tenant SaaS, billing, or hosted control-plane code.
- **`testfaf.dev`** is a separate managed hosted service maintained outside this repository.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, tests and oracles, design docs, and commit style. The [CHANGELOG](./CHANGELOG.md) lists notable changes. Report security issues privately as described in [SECURITY.md](./SECURITY.md).

## License

MIT
