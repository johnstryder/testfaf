#!/usr/bin/env bash
# Build testfaf images with podman, push them to the Cloudflare registry, pin their account + digests in wrangler.jsonc.
#   ./push-image.sh            # both images
#   ./push-image.sh full       # just the image with every toolchain
#   ./push-image.sh bun        # just the small Bun shard image
# Needs CLOUDFLARE_ACCOUNT_ID plus wrangler credentials (CLOUDFLARE_API_KEY/EMAIL or API token).
# wrangler.jsonc then holds your account ID: do not commit it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; cd "$here"
which="${1:-all}"
[[ "$which" =~ ^(all|full|bun)$ ]] || { echo "usage: $0 [all|full|bun]" >&2; exit 2; }
[[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ ]] || { echo "set CLOUDFLARE_ACCOUNT_ID to your 32-character account ID" >&2; exit 2; }
dig=$(mktemp); trap 'rm -f "$dig"' EXIT
npx wrangler containers registries credentials registry.cloudflare.com --push --expiration-minutes 30 \
  | podman login --username v1 --password-stdin registry.cloudflare.com
push() { # <repo> <dockerfile>
  local tag="registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/$1:$(date +%Y%m%d%H%M)"
  podman build -f "$2" -t "$tag" .
  podman push --format v2s2 --digestfile "$dig" "$tag"
  sed -i -E "s|registry\.cloudflare\.com/[^/\"]+/$1@sha256:[0-9a-f]+|registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/$1@$(cat "$dig")|" wrangler.jsonc
  echo "pinned $1 $(cat "$dig")"
}
if [[ "$which" == all || "$which" == full ]]; then ./stage.sh; push testfaf-sandbox Dockerfile; fi
if [[ "$which" == all || "$which" == bun ]]; then push testfaf-bun Dockerfile.bun; fi
echo "The Worker needs a SANDBOX_TOKEN secret before it runs anything: see the top of worker.ts"
