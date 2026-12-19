#!/usr/bin/env bash
# Build testfaf images with podman, push them to the Cloudflare registry, pin their account + digests in wrangler.jsonc.
#   ./push-image.sh            # both images
#   ./push-image.sh bun        # just the small Bun shard image
# Needs CLOUDFLARE_ACCOUNT_ID plus wrangler credentials (CLOUDFLARE_API_KEY/EMAIL or API token).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; cd "$here"
which="${1:-all}"
npx wrangler containers registries credentials registry.cloudflare.com --push --expiration-minutes 30 \
  | podman login --username v1 --password-stdin registry.cloudflare.com
push() { # <repo> <dockerfile>
  local tag="registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/$1:$(date +%Y%m%d%H%M)" dig
  podman build -f "$2" -t "$tag" .
  dig=$(mktemp); podman push --format v2s2 --digestfile "$dig" "$tag"
  sed -i -E "s|registry\.cloudflare\.com/[^/\"]+/$1@sha256:[0-9a-f]+|registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/$1@$(cat "$dig")|" wrangler.jsonc
  echo "pinned $1 $(cat "$dig")"
}
if [[ "$which" == all || "$which" == full ]]; then ./stage.sh; push testfaf-sandbox Dockerfile; fi
if [[ "$which" == all || "$which" == bun ]]; then push testfaf-bun Dockerfile.bun; fi
