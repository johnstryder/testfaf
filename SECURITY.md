# Security policy

## Supported versions

testfaf has not had a tagged release yet. Security fixes go to the `main` branch. Once releases start, the latest release will get fixes too.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a security problem.**

Report it privately through GitHub security advisories:

1. Go to the [Security tab](https://github.com/johnstryder/testfaf/security) of this repository.
2. Click **Report a vulnerability**, or open [this link](https://github.com/johnstryder/testfaf/security/advisories/new) directly.
3. Describe the problem, how to reproduce it, and what an attacker could do with it.

Only the maintainers can see the report. Expect an acknowledgement within a week. We will work with you on a fix in a private fork, agree a disclosure date with you, and credit you in the advisory unless you would rather not be named.

## Scope

This policy covers the open-source testfaf code in this repository:

- the server and its HTTP API and MCP endpoint (`src/`)
- the isolation backends (`process`, `namespace`, `firecracker`, `cloudflare`, `kubernetes`)
- the `testfaf ci` client and the GitHub Action (`action.yml`)
- the Cloudflare Worker in `deploy/cloudflare/` and Kubernetes manifests in `deploy/kubernetes/`

Examples of what we want to hear about:

- escaping a sandbox
- reading or writing files outside a workspace
- bypassing `TESTFAF_API_TOKEN` auth
- leaking a token
- test output injecting commands into CI

The hosted testfaf.dev service is a separate product and is out of scope here. Report issues with it through testfaf.dev.

Note that the `process` isolation backend runs tests as ordinary local processes with no sandbox, and `namespace` only separates PIDs and mounts. For untrusted code, use `firecracker`, `cloudflare`, or `kubernetes` (with `TESTFAF_ALLOWED_ISOLATIONS=kubernetes` and a sandboxed `RuntimeClass` such as Kata/gVisor when running untrusted workloads). Keep the server off public networks unless `TESTFAF_API_TOKEN` is set.
