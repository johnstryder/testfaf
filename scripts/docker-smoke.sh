#!/usr/bin/env bash
# Smoke-tests a running testfaf server: GET /health, then upload_test + run_test on a tiny bun suite.
# Usage: scripts/docker-smoke.sh [url]   (TESTFAF_API_TOKEN is sent as a bearer token when set;
#        TESTFAF_SMOKE_ISOLATION picks the isolation backend, default "process")
set -euo pipefail

URL="${1:-${TESTFAF_URL:-http://127.0.0.1:8787}}"
ISOLATION="${TESTFAF_SMOKE_ISOLATION:-process}"
AUTH=()
if [ -n "${TESTFAF_API_TOKEN:-}" ]; then AUTH=(-H "Authorization: Bearer ${TESTFAF_API_TOKEN}"); fi

for _ in $(seq 1 30); do
  if curl -fsS "${URL}/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
echo "--- GET /health"
curl -fsS "${URL}/health"
echo

echo "--- POST /v0/upload_test"
upload=$(curl -fsS "${AUTH[@]}" -H 'content-type: application/json' "${URL}/v0/upload_test" -d '{
  "name": "docker-smoke",
  "files": {
    "package.json": "{\"name\":\"smoke\",\"type\":\"module\"}",
    "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
    "test/add.test.ts": "import { expect, test } from \"bun:test\";\nimport { add } from \"../src/add.ts\";\ntest(\"add\", () => expect(add(2, 3)).toBe(5));\n"
  }
}')
echo "${upload}"
workspace=$(printf '%s' "${upload}" | sed -n 's/.*"workspaceId":"\([^"]*\)".*/\1/p')
[ -n "${workspace}" ] || { echo "no workspaceId in upload_test response" >&2; exit 1; }

echo "--- POST /v0/run_test (isolation=${ISOLATION})"
run=$(curl -fsS "${AUTH[@]}" -H 'content-type: application/json' "${URL}/v0/run_test" \
  -d "{\"workspaceId\":\"${workspace}\",\"isolation\":\"${ISOLATION}\",\"noCache\":true}")
echo "${run}"
printf '%s' "${run}" | grep -q '"ok":true' || { echo "run_test did not pass" >&2; exit 1; }
printf '%s' "${run}" | grep -q '"passed":1' || { echo "expected 1 passed test" >&2; exit 1; }
echo "--- smoke test passed"
