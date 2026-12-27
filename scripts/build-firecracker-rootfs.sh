#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
FC_DIR="${ROOT_DIR}/.testfaf/firecracker"
IMG_DIR="${FC_DIR}/images"
STAGE_DIR="${FC_DIR}/rootfs-stage"

mkdir -p "${IMG_DIR}"
rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}"

# 1. Fetch tiny Alpine minirootfs (~3.5MB) for /bin/sh, rm, standard POSIX layout
# The hash is from the .sha256 file next to the tarball on dl-cdn.alpinelinux.org.
# When bumping: pick a supported release from https://alpinelinux.org/releases/ and update both.
ALPINE_VERSION="3.25.1"
ALPINE_SHA256="b1382140c8e6c1b83d2aa7a1e2f1ea96d049110e9e75f79ea64af63ec0fa5a53"
ALPINE_FILE="alpine-minirootfs-${ALPINE_VERSION}-x86_64.tar.gz"
ALPINE_TGZ="${FC_DIR}/${ALPINE_FILE}"
if [ ! -f "${ALPINE_TGZ}" ]; then
  curl -fsSL "https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION%.*}/releases/x86_64/${ALPINE_FILE}" -o "${ALPINE_TGZ}"
fi
if ! echo "${ALPINE_SHA256}  ${ALPINE_TGZ}" | sha256sum -c - >/dev/null; then
  rm -f "${ALPINE_TGZ}"
  echo "${ALPINE_FILE} does not match its pinned SHA-256. Deleted it; nothing was built." >&2
  exit 1
fi
tar -xzf "${ALPINE_TGZ}" -C "${STAGE_DIR}"

# 2. Compile our static PID 1 vsock guest runner directly into /sbin/testfaf-init
gcc -static -O2 -Wall -Wextra "${ROOT_DIR}/guest/init.c" -o "${STAGE_DIR}/sbin/testfaf-init"
chmod +x "${STAGE_DIR}/sbin/testfaf-init"

# 3. Copy host Bun + its exact shared libraries into the rootfs (zero extra downloads!)
mkdir -p "${STAGE_DIR}/usr/bin" "${STAGE_DIR}/usr/lib" "${STAGE_DIR}/lib64" "${STAGE_DIR}/work" "${STAGE_DIR}/tmp"
BUN_BIN="$(which bun)"
cp -L "${BUN_BIN}" "${STAGE_DIR}/usr/bin/bun"
chmod +x "${STAGE_DIR}/usr/bin/bun"

for lib in $(ldd "${BUN_BIN}" | awk '/=> \// {print $3} /^\s*\// {print $1}'); do
  if [ -f "${lib}" ]; then
    dest_dir="${STAGE_DIR}$(dirname "${lib}")"
    mkdir -p "${dest_dir}"
    cp -L "${lib}" "${dest_dir}/$(basename "${lib}")"
  fi
done

# Ensure /lib64/ld-linux-x86-64.so.2 exists
if [ -f /lib64/ld-linux-x86-64.so.2 ] && [ ! -f "${STAGE_DIR}/lib64/ld-linux-x86-64.so.2" ]; then
  cp -L /lib64/ld-linux-x86-64.so.2 "${STAGE_DIR}/lib64/ld-linux-x86-64.so.2"
fi

# 4. Build ext4 image directly with mkfs.ext4 -d (ZERO sudo / ZERO loop mount!)
OUT_IMG="${IMG_DIR}/rootfs.ext4"
rm -f "${OUT_IMG}"
mkfs.ext4 -q -d "${STAGE_DIR}" -L testfaf "${OUT_IMG}" 256M

rm -rf "${STAGE_DIR}"
ls -lh "${OUT_IMG}"
