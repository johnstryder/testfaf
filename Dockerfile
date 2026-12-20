# syntax=docker/dockerfile:1
#
# Self-hosted testfaf server: `docker run -p 8787:8787 -v testfaf-data:/data ghcr.io/<owner>/testfaf`
#
# The image is deliberately slim: Bun (so the `bun` runner works), git (for `gitUrl` uploads and
# `patch`/`diff` edits) and util-linux `unshare` (for `namespace` isolation). Other toolchains
# (Python, Go, Rust, JVM, ...) are added by extending this image; see README "Docker".

ARG BUN_VERSION=1.4

FROM docker.io/oven/bun:${BUN_VERSION}-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM docker.io/oven/bun:${BUN_VERSION}-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY src ./src
RUN chmod +x src/cli.ts \
 && ln -s /app/src/cli.ts /usr/local/bin/testfaf \
 && mkdir -p /data \
 && chown bun:bun /data

ENV TESTFAF_HOST=0.0.0.0 \
    TESTFAF_PORT=8787 \
    TESTFAF_DATA_DIR=/data \
    NODE_ENV=production

USER bun
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.TESTFAF_PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# tini reaps the shard process groups the runner starts and forwards SIGTERM to the server.
ENTRYPOINT ["/usr/bin/tini", "--", "testfaf"]
CMD ["serve"]
