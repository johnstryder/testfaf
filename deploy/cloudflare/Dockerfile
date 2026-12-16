# testfaf on Cloudflare Containers: every toolchain the 11-language benchmark needs.
# The donor image ships sandbox-shim (used by @cloudflare/sandbox Files). Keep the tag
# equal to the installed @cloudflare/sandbox version.
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    PATH=/usr/local/go/bin:/root/.cargo/bin:/root/.bun/bin:/usr/local/zig:$PATH \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip xz-utils zstd build-essential cmake \
      python3 python3-pytest openjdk-21-jdk-headless maven e2fsprogs && \
    rm -rf /var/lib/apt/lists/*

# Bun, Go, Rust + cargo-nextest, Zig
RUN curl -fsSL https://nodejs.org/dist/v22.21.1/node-v22.21.1-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1 && \
    curl -fsSL https://bun.sh/install | bash && \
    curl -fsSL https://go.dev/dl/go1.25.5.linux-amd64.tar.gz | tar -C /usr/local -xz && \
    curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal && \
    curl -fsSL https://get.nexte.st/latest/linux | tar -xz -C /root/.cargo/bin && \
    mkdir -p /usr/local/zig && \
    curl -fsSL https://ziglang.org/download/0.15.2/zig-x86_64-linux-0.15.2.tar.xz | tar -xJ -C /usr/local/zig --strip-components=1

# testfaf itself (copied in by `bun run stage`)
COPY testfaf-src /opt/testfaf
WORKDIR /opt/testfaf
RUN bun install --frozen-lockfile && \
    bunx playwright@latest install-deps chromium && rm -rf /var/lib/apt/lists/*

# Warm toolchain caches (maven repo, bun cache, go/cargo builds) with a tiny bench pass.
RUN bun run bench/run-language-benchmarks.ts --files 2 --shards 2 --work-dir /tmp/warm > /tmp/warm.json; \
    cat /tmp/warm.json | head -c 4000; rm -rf /tmp/warm

# Firecracker guest rootfs (Alpine + bun + vsock init), built against this image's bun.
RUN bash scripts/build-firecracker-rootfs.sh

RUN mkdir -p /workspace
CMD ["sleep", "infinity"]
