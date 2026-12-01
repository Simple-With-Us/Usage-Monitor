# syntax=docker/dockerfile:1.29
FROM node:24.22.3-bookworm-slim AS build

# python3 + make + g++ are required by the builder stage only.  better-sqlite3
# 13.0.3 dropped its `install` script (`prebuild-install || node-gyp rebuild --release`),
# so npm falls back to its default `node-gyp rebuild`.  node-gyp needs a Python
# interpreter to run its configure step, and the C++ toolchain (make, g++) is needed
# if the compile proceeds, neither of which is in the slim base image — so `npm ci`
# died with "Could not find any Python installation to use" and the image never built.
# Do NOT "fix" this with `npm ci --ignore-scripts`: the builder relies on npm's
# postinstall to run `prisma generate`, and skipping install scripts would leave
# the Prisma client ungenerated.
# The runtime stage below stays slim; only the builder carries the toolchain.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates curl python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Next inlines NEXT_PUBLIC_* at `npm run build`.  Coolify must pass this as a
# build-time env (is_buildtime=true); runtime Infisical inject cannot reach the
# client bundle.  ARG is required for Dockerfile builds — host env is not
# visible inside RUN without it.
ARG NEXT_PUBLIC_SENTRY_DSN=""
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN
# Public upload routing is build-time configuration; runtime injection is too late.
ARG SENTRY_ORG="simple-with-us"
ARG SENTRY_SELF_PROJECT="usage-monitor"
ENV SENTRY_ORG=${SENTRY_ORG} SENTRY_SELF_PROJECT=${SENTRY_SELF_PROJECT}
# Bind the compiled SDK release to the same revision exposed by runtime health.
# Docker stages do not inherit ARG/ENV values from the later runtime stage.
ARG SOURCE_COMMIT=""
ARG GIT_COMMIT_SHA=""
ENV SOURCE_COMMIT=${SOURCE_COMMIT} GIT_COMMIT_SHA=${GIT_COMMIT_SHA}
# FETCH_LITESTREAM_REQUIRED: this image runs with replication configured, so a
# missing binary is a broken image, not a degraded one — start-with-litestream.sh
# fails closed and the container crash-loops. Without this the fetch only warned,
# so a transient CDN flake produced a green build and a deploy that could never
# succeed (and stayed unfixable, because the bad image is cached against the
# commit SHA). The explicit test after it guards against the fetch script ever
# regaining a silent-skip path.
# The upload token is available only to this RUN via BuildKit, never ARG/ENV.
# Builders without a secret keep the credential-free CI/local build path.
# Coolify's secret mode passes every build variable as a secret, including
# public routing and revision values that otherwise arrive as build arguments.
# Optional file mounts preserve ARG/ENV fallbacks when a secret is absent.
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN,env=SENTRY_AUTH_TOKEN,required=false \
    --mount=type=secret,id=NEXT_PUBLIC_SENTRY_DSN,required=false \
    --mount=type=secret,id=SENTRY_ORG,required=false \
    --mount=type=secret,id=SENTRY_SELF_PROJECT,required=false \
    --mount=type=secret,id=SOURCE_COMMIT,required=false \
    --mount=type=secret,id=GIT_COMMIT_SHA,required=false \
    for key in NEXT_PUBLIC_SENTRY_DSN SENTRY_ORG SENTRY_SELF_PROJECT SOURCE_COMMIT GIT_COMMIT_SHA; do \
      if [ -s "/run/secrets/$key" ]; then export "$key=$(cat "/run/secrets/$key")"; fi; \
    done \
  && npm run build \
  && FETCH_LITESTREAM_REQUIRED=true bash scripts/fetch-litestream.sh \
  && test -x bin/litestream \
  && ./bin/litestream version

FROM node:24.22.3-bookworm-slim AS runtime

# Coolify / CI pass the git SHA as SOURCE_COMMIT (or COOLIFY_CONTAINER_NAME alone).
# Bake it into the image so /api/health revision is correct even when a stale
# runtime GIT_COMMIT_SHA is absent or Coolify omits the runtime inject.
ARG SOURCE_COMMIT=""
ARG GIT_COMMIT_SHA=""
ENV SOURCE_COMMIT=${SOURCE_COMMIT}     GIT_COMMIT_SHA=${GIT_COMMIT_SHA}

ARG INFISICAL_CLI_VERSION=0.43.114

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates curl util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && arch="$(uname -m)" \
  && case "${arch}" in \
       aarch64|arm64) cli_arch=arm64 ;; \
       x86_64|amd64) cli_arch=amd64 ;; \
       *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
     esac \
  # flock(1) is not optional: the weekly R2 archive holds an exclusive lock on
  # its work dir so that a container that replaces this one can tell a LIVE run
  # from a dead one (UM-1683).  A pid cannot do that — each container has a
  # private pid namespace, so the next container's pid lookup says "gone" even
  # while the old container is still running the archive, and the sweep would
  # delete a live run's work dir.  The lock lives on the shared data volume,
  # so every container sees it and the kernel drops it when the holder dies.
  # Without flock the reclaim silently degrades to a 24-hour age guard, which
  # is the exact 26 GB leak this fixes — so assert it at build time rather
  # than discover it in production.
  && command -v flock \
  && flock --version \
  # --retry + --http1.1: this exact download killed two production deploys on
  # 2026-08-12 with `curl: (16) Error in the HTTP2 framing layer` — a transient
  # GitHub-CDN/HTTP2 flake with no retry to absorb it, which then stalled the
  # whole serialized build queue behind the failed deploy. HTTP/1.1 sidesteps
  # the framing bug class; --retry-all-errors covers the rest.
  #
  # The retry BUDGET matters as much as the flags.  Measured on 2026-11-09,
  # the release-asset CDN degrades in rotating windows of roughly 20 seconds
  # to 2 minutes, and the window moves between assets: the same release's
  # arm64 asset served 200 while its amd64 asset returned 504.  The previous
  # 5x2s budget spans about 10 seconds, which cannot survive one of those
  # windows, so the build failed on a CDN state it had no chance to wait out.
  # 180 seconds is the bound; a genuinely missing asset still fails closed.
  && curl -fsSL --http1.1 --retry 10 --retry-delay 10 --retry-max-time 180 --retry-all-errors -o /tmp/infisical.tgz \
       "https://github.com/Infisical/cli/releases/download/v${INFISICAL_CLI_VERSION}/cli_${INFISICAL_CLI_VERSION}_linux_${cli_arch}.tar.gz" \
  && tar -xzf /tmp/infisical.tgz -C /tmp \
  && install -m 0755 /tmp/infisical /usr/local/bin/infisical \
  && rm -rf /tmp/infisical /tmp/infisical.tgz /tmp/completions /tmp/manpages /tmp/LICENSE /tmp/README.md \
  && infisical --version

WORKDIR /app
# INFISICAL_UM_PROJECT_ID is a project address, not a secret. Coolify does
# not store it (#1211). Baking it is what lets start-with-infisical.sh find
# the store when only CLIENT_ID/SECRET are in the container env.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    INFISICAL_ENV=prod \
    INFISICAL_UM_PROJECT_ID=86e35e51-91bc-4dfd-a045-4484726b9c40

# Startup migrations intentionally use the pinned Prisma CLI from devDependencies,
# so retain the verified build dependency tree instead of pruning it here.
COPY --from=build --chown=node:node /app /app

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health >/dev/null || exit 1

# Prefer Infisical inject when bootstrap client credentials are present; otherwise
# fall through to the existing start wrapper (host-materialized env_file path).
CMD ["bash", "scripts/start-with-infisical.sh"]
