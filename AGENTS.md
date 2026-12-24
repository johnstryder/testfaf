# Repository Guidelines (`testfaf`)

## Strict Product Boundary: Open-Source `testfaf` vs. Hosted `testfaf.dev`

This repository (`testfaf`) and the hosted service (`testfaf.dev` / `testfaf-web`) are **two completely separate things**. Keep that boundary hard and unambiguous.

- **`testfaf` (this repository)** is the open-source, self-hosted test execution tool designed to make it effortless to run test suites fast on **your own hardware** (local processes, Linux namespaces, Firecracker KVM microVMs, or your own Cloudflare account).
- **`testfaf.dev`** is a separate managed hosted product. Accounts, API key management, subscriptions, billing, plans, quotas, multi-tenant control plane, and production VPS/hosting configs live **outside this repository**.

### Never add to this repository

1. **No hosted SaaS, billing, plans, quotas, or multi-tenancy.**
   - Never add `src/hosted/`, `deploy/hosted/`, `TenantPool`, `cfg.tenant`, `QuotaExceededError`, plan tiers (`pro`/`team`), `acct_*` IDs, Stripe/checkout URLs, subscription checks, or HTTP `402` billing logic.
2. **No `testfaf.dev` defaults or hosted-service coupling in CLI, API, or Actions.**
   - Default server URLs must target local/self-hosted usage (e.g., `http://127.0.0.1:8787`) or require the user to pass their own `--url` / `TESTFAF_URL`.
   - Use `TESTFAF_API_TOKEN` for optional bearer auth—never hardcode `https://testfaf.dev`, `tfaf_live_*` keys, or hosted-specific error messages as defaults.
3. **No hosted-vs-self-hosted branching inside core services.**
   - Core modules (`src/config.ts`, `src/services/*`, `src/sandbox/*`, `deploy/cloudflare/*`) must remain clean, general-purpose open-source engine code—never `if (cfg.tenant)` or `if (hosted)` checks.
4. **No personal or machine-specific deployment artifacts.**
   - Never commit single-VPS systemd units, `testfaf-web` reverse-proxy wiring, or personal Cloudflare account IDs.
5. **No dashboards, telemetry, or cross-run analytics, including design docs for them.**
   - They belong in `testfaf-web`. This engine may only return raw fields in its responses. If a feature could fit either repo, ask the maintainer which one before writing code or docs.

### Finishing work

- When a code task passes its checks, push your branch, open a PR, and report the CI result. Merge only when the maintainer says so.
- Never hand-edit the runner count in a feature PR. Update it once, from `RunnerKind`, after the runner PRs land.

*(Note: `AGENT.md` is the copy-paste user guide for coding agents connecting to a `testfaf` MCP server; this file is the contributor/agent guide for developing `testfaf` itself.)*
