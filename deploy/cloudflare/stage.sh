#!/usr/bin/env bash
# Copy the testfaf sources the container image needs into the build context.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/../.."
rm -rf "$here/testfaf-src"; mkdir -p "$here/testfaf-src"
cp -r "$root/src" "$root/bench" "$root/package.json" "$root/bun.lock" "$root/tsconfig.json" "$here/testfaf-src/"
