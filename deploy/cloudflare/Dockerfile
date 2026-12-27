# testfaf on Cloudflare Containers: every toolchain the 11-language benchmark needs.
# The donor image ships sandbox-shim. The Worker no longer depends on @cloudflare/sandbox,
# so this tag is pinned on its own.
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM docker.io/library/ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive \
    PATH=/usr/local/go/bin:/usr/local/cargo/bin:/usr/local/zig:$PATH \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip xz-utils zstd build-essential cmake \
      python3 python3-pytest openjdk-21-jdk-headless maven e2fsprogs && \
    rm -rf /var/lib/apt/lists/*

# Tests run as this user (see SHARD_SCRIPT in worker.ts).
RUN useradd --create-home --shell /bin/bash shard && install -d -o shard -g shard /workspace

# Node, Bun, Go, Rust + cargo-nextest, Zig. To update one, take its SHA-256 from:
#   Node     https://nodejs.org/dist/v<version>/SHASUMS256.txt
#   Bun      https://github.com/oven-sh/bun/releases/download/bun-v<version>/SHASUMS256.txt
#   Go       https://go.dev/dl/?mode=json&include=all
#   rustup   https://static.rust-lang.org/rustup/archive/<version>/x86_64-unknown-linux-gnu/rustup-init.sha256
#   nextest  the asset digest on https://github.com/nextest-rs/nextest/releases
#   Zig      https://ziglang.org/download/index.json
# rustup itself checks the SHA-256 of the Rust toolchain it downloads.
RUN cd "$(mktemp -d)"; \
    get() { curl -fsSL "$2" -o "$3"; echo "$1  $3" | sha256sum -c -; }; \
    get 680d3f30b24a7ff24b98db5e96f294c0070f8f9078df658da1bce1b9c9873c88 https://nodejs.org/dist/v22.21.1/node-v22.21.1-linux-x64.tar.xz node.tar.xz; \
    tar -xJf node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
    get 94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip bun.zip; \
    unzip -q bun.zip; install -m 0755 bun-linux-x64/bun /usr/local/bin/bun; ln -s bun /usr/local/bin/bunx; \
    get 9e9b755d63b36acf30c12a9a3fc379243714c1c6d3dd72861da637f336ebb35b https://go.dev/dl/go1.25.5.linux-amd64.tar.gz go.tar.gz; \
    tar -xzf go.tar.gz -C /usr/local --no-same-owner; \
    get 20a06e644b0d9bd2fbdbfd52d42540bdde820ea7df86e92e533c073da0cdd43c https://static.rust-lang.org/rustup/archive/1.28.2/x86_64-unknown-linux-gnu/rustup-init rustup-init; \
    chmod +x rustup-init; \
    CARGO_HOME=/usr/local/cargo RUSTUP_HOME=/home/shard/.rustup ./rustup-init -y --no-modify-path --profile minimal --default-toolchain 1.101.0; \
    chown -R shard:shard /home/shard/.rustup; \
    get 4168dffaa1d41dd9490c7027e4f59fe654d0a139cebcc96bf418d42c7c4b0e31 https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-0.9.154/cargo-nextest-0.9.154-x86_64-unknown-linux-gnu.tar.gz nextest.tar.gz; \
    tar -xzf nextest.tar.gz -C /usr/local/cargo/bin --no-same-owner; \
    get 02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239 https://ziglang.org/download/0.15.2/zig-x86_64-linux-0.15.2.tar.xz zig.tar.xz; \
    mkdir /usr/local/zig; tar -xJf zig.tar.xz -C /usr/local/zig --strip-components=1 --no-same-owner; \
    rm -rf "$PWD"

# testfaf itself (copied in by stage.sh)
COPY testfaf-src /opt/testfaf
WORKDIR /opt/testfaf
RUN bun install --frozen-lockfile && \
    bunx playwright@1.66.1 install-deps chromium && rm -rf /var/lib/apt/lists/* /root/.bun

# Warm the test user's caches (maven repo, bun cache, go/cargo builds, chromium) with a tiny bench pass.
RUN install -d -o shard -g shard /ms-playwright; \
    setpriv --reuid=shard --regid=shard --clear-groups env HOME=/home/shard \
      bun run bench/run-language-benchmarks.ts --files 2 --shards 2 --work-dir /tmp/warm > /tmp/warm.json || true; \
    head -c 6000 /tmp/warm.json; rm -rf /tmp/warm /tmp/warm.json; \
    chown -R root:root /ms-playwright

# Firecracker guest rootfs (Alpine + bun + vsock init), built against this image's bun.
# The script skips its own download when this file is there. SHA-256 from the .sha256 file next to it.
RUN tgz=/opt/testfaf/.testfaf/firecracker/alpine-minirootfs.tar.gz; \
    curl -fsSL https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-minirootfs-3.21.3-x86_64.tar.gz -o "$tgz"; \
    echo "1a694899e406ce55d32334c47ac0b2efb6c06d7e878102d1840892ad44cd5239  $tgz" | sha256sum -c -; \
    bash scripts/build-firecracker-rootfs.sh; rm "$tgz"

WORKDIR /
# bash, not a bare sleep, as process 1: it clears away the dead processes that runs leave behind.
CMD ["/bin/bash", "-c", "sleep infinity & wait"]
