# Hosted runner

`testfaf-web` (public, checks the API key and subscription) → this runner (localhost only) → Cloudflare containers.

1. Deploy the sandbox Worker first: `cd deploy/cloudflare && bunx wrangler deploy`.
2. Copy `src/`, `package.json` and `bun.lock` to `/opt/testfaf`, then `bun install --frozen-lockfile --production`.
3. Install `bun` at `/usr/local/bin/bun` (the service cannot read home folders).
4. Create `/etc/testfaf/runner.env` (root, mode 600) with the variables listed in the unit file.
5. Install `testfaf-runner.service`, then set `RUNNER_URL=http://127.0.0.1:8621` and the same `RUNNER_TOKEN` in testfaf-web's `.env`.

Monthly container-hours per plan: `TESTFAF_PRO_HOURS` (default 100) and `TESTFAF_TEAM_HOURS` (default 400).
