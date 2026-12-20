## What and why

<!-- What does this change, and why? Link the issue or docs/explore/ design doc it implements. -->

Closes #

## How it was checked

<!-- Which tests or oracles cover this? For a bug fix, name the regression test. If a LAW changed, say who decided and when. -->

## Checklist

- [ ] `bun run typecheck` passes
- [ ] `bun test` passes
- [ ] `bun run test:oracles` passes (needed for changes to run selection, the cache, edits or runner adapters)
- [ ] The PR title follows [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, ...)
- [ ] `docs/GLOSSARY.md`, `docs/explore/`, the README and `CHANGELOG.md` (under **Unreleased**) are updated where this change affects them
- [ ] Stays within the open-source boundary in [AGENTS.md](https://github.com/johnstryder/testfaf/blob/main/AGENTS.md): no hosted/SaaS, billing or multi-tenancy code, no testfaf.dev defaults, no hosted branches in core services, and no personal or machine-specific config
