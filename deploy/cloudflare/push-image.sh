#!/usr/bin/env bash
# Build the testfaf image with podman, push it to the Cloudflare registry, pin its digest in wrangler.jsonc.
# Needs CLOUDFLARE_ACCOUNT_ID plus wrangler credentials (CLOUDFLARE_API_KEY/EMAIL or API token).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; cd "$here"
./stage.sh
tag="registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/testfaf-sandbox:$(date +%Y%m%d%H%M)"
podman build -t "$tag" .
npx wrangler containers registries credentials registry.cloudflare.com --push --expiration-minutes 30 \
  | podman login --username v1 --password-stdin registry.cloudflare.com
dig=$(mktemp); podman push --format v2s2 --digestfile "$dig" "$tag"
sed -i -E "s|(testfaf-sandbox)@sha256:[0-9a-f]+|\1@$(cat "$dig")|" wrangler.jsonc
echo "pinned $(cat "$dig")"
