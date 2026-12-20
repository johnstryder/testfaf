# Contributing to testfaf

Thanks for helping. testfaf is an open-source, self-hosted test runner. It runs test suites fast on your own hardware. This guide covers setup, how the project checks itself, how design work is written down, and what does not belong in this repository.

Before you change anything, read [AGENTS.md](./AGENTS.md). It is short, and it sets the product boundary that every change must keep (summarized [below](#the-open-source-boundary)).

## Setup

You need [Bun](https://bun.sh) (CI uses the latest release). The `firecracker` and `namespace` isolation backends also need Linux. Everything else, including the default `process` backend, runs anywhere Bun runs.

```bash
bun install
bun run typecheck   # tsc --noEmit
bun test            # unit and integration tests in test/
bun run test:oracles  # property-based oracles in oracles/ (vitest)
```

To run the server locally:

```bash
bun run serve       # listens on http://127.0.0.1:8787
```

CI (`.github/workflows/ci.yml`) runs `bun install --frozen-lockfile`, `bun run typecheck` and `bun test` on every pull request. CI does not run the oracles yet, so run `bun run test:oracles` yourself when you touch run selection, the cache, edits or a runner adapter.

## Tests and oracles

There are two kinds of check:

- **`test/*.test.ts`** (`bun test`): example-based tests for specific behaviour and past bugs.
- **`oracles/*.oracle.ts`** (`bun run test:oracles`): property-based checks, run with vitest, [`fast-check`](https://fast-check.dev) and [`@tanstack/oracles`](https://www.npmjs.com/package/@tanstack/oracles).

### How an oracle works

Each oracle file opens with a comment that states one or more **LAWs**: plain-English promises testfaf makes, numbered `LAW 1`, `LAW 2`, and so on. From `oracles/affected.oracle.ts`:

> LAW 1 (no false green): for every project and every sequence of edits, an `affected` run reports exactly the tests that would fail if everything ran.

Below the LAWs:

- An **Authority** line records who decided the rule and when, quoting the decision. The LAW is that decision, written so it can be checked.
- A note explains how the oracle knows the right answer *without* running testfaf a second way, for example by arithmetic over a generated project.
- `useServer()` from `oracles/server.ts` starts the real `testfaf serve` on a free port with a temporary data directory. The oracle talks to it over HTTP, just as a user would.
- fast-check generates random projects and edit sequences. `oracleProperty` compares each observation with the expected answer and reports the smallest failing case it can find.

When you work on an oracle:

- **Do not weaken a LAW to make it pass.** If a LAW fails, either testfaf has a bug or the LAW is wrong. A LAW changes only when its Authority changes, and then the comment says who decided and when.
- **A new promise gets a new LAW.** Add it to the matching oracle file, or start a new `oracles/<area>.oracle.ts` with the same header layout.
- **A bug fix gets a test.** Add a regression test in `test/`. If the bug broke a LAW, the oracle should have been able to find it, so check whether the generator needs to reach that case.

## Design docs and the glossary

Larger changes start as a design doc before any code is written.

- **`docs/explore/*.md`** holds explorations, one per problem (flake quarantine, shard balancing, E2E selection, and others). Each opens with a status line, such as `Status: design only, no code changed`. It states the problem, what the code does today (citing files), the options, and the decisions made. When a later PR changes the facts, update the doc in place with a dated note or a strikethrough instead of letting it go stale.
- **`docs/GLOSSARY.md`** defines every term testfaf uses and its status: `main` (in the code), a PR number, or `proposed` (only in a design doc). Cite a symbol and its file, not a line number, so the entry survives edits. When your PR adds, renames or ships a term, update the glossary in the same PR.

If you want to propose something big, open a feature request first, then a PR that adds or edits a `docs/explore/` doc. Implementation PRs can then link to the settled doc.

## Commit style

Use [Conventional Commits](https://www.conventionalcommits.org), as in the existing history:

```
<type>(<optional scope>): <what changes, in plain words>
```

- Types used here: `feat`, `fix`, `perf`, `docs`, `chore`. Add `refactor`, `test` or `ci` when they fit.
- Scopes are optional. Use them for a tool, area or doc, for example `feat(run_test)`, `feat(cloudflare)`, `docs(e2e-selection)`.
- Write the subject as the behaviour a user sees, not the code you touched. Two examples from the log: `fix: a run in which no test ran is not green` and `fix: keep the runner you chose after an edit`.
- Keep each commit to one change. Squash-merged PRs get the PR number appended, for example `(#14)`.

## Pull requests

1. Fork, then branch from `main`.
2. Keep the PR to one change, and say in the description which LAW, test or design doc it relates to.
3. Run `bun run typecheck`, `bun test` and, where relevant, `bun run test:oracles` before you push.
4. Update `docs/GLOSSARY.md`, the matching `docs/explore/` doc, the README and `CHANGELOG.md` (under **Unreleased**) when your change affects them.
5. Fill in the PR template checklist.

## The open-source boundary

testfaf (this repository) is the open-source, self-hosted tool. **testfaf.dev** is a separate hosted product, maintained elsewhere. The full rules are in [AGENTS.md](./AGENTS.md). In short:

- **No hosted SaaS code.** No multi-tenancy, accounts, billing, plans, quotas, subscriptions, `402` responses, Stripe, `src/hosted/` or `deploy/hosted/`.
- **No testfaf.dev defaults.** CLI commands, `action.yml` and docs default to a self-hosted server (`http://127.0.0.1:8787`) or to the user's own `--url` / `TESTFAF_URL` and `TESTFAF_API_TOKEN`.
- **No hosted-vs-self-hosted branches in core code.** `src/config.ts`, `src/services/*`, `src/sandbox/*` and `deploy/cloudflare/*` stay general-purpose.
- **No personal or machine-specific artifacts.** No single-server systemd units, personal Cloudflare account IDs, private hostnames or personal emails.

PRs that cross this line will be asked to change, however useful the feature is.

## Reporting bugs and security issues

- Bugs and feature requests: [open an issue](https://github.com/johnstryder/testfaf/issues/new/choose) using a template.
- Security vulnerabilities: do **not** open a public issue. Follow [SECURITY.md](./SECURITY.md).

Everyone taking part is expected to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](./LICENSE).
