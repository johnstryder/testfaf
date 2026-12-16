#!/usr/bin/env bash
# Copy the testfaf sources the container image needs into the build context.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/../.."
rm -rf "$here/testfaf-src"; mkdir -p "$here/testfaf-src"
cp -r "$root/src" "$root/bench" "$root/package.json" "$root/bun.lock" "$root/tsconfig.json" "$here/testfaf-src/"
# Firecracker: binary + guest kernel from the local install; rootfs is rebuilt in the image.
cp -r "$root/scripts" "$root/guest" "$here/testfaf-src/"
mkdir -p "$here/testfaf-src/.testfaf/firecracker/bin" "$here/testfaf-src/.testfaf/firecracker/images"
cp "$root/.testfaf/firecracker/bin/firecracker" "$here/testfaf-src/.testfaf/firecracker/bin/"
cp "$root/.testfaf/firecracker/images/vmlinux" "$here/testfaf-src/.testfaf/firecracker/images/"
