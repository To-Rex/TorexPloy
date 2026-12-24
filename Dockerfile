# TorexPloy control plane.
#
# The server runs TypeScript directly on Node (type stripping), so the image
# carries sources, not a compiled bundle. The dashboard is built in its own
# stage and only its static output is shipped. The external builders —
# Nixpacks, Railpack and pack (Cloud Native Buildpacks) — are static binaries
# fetched, with buildx and compose, in a stage of their own, checked against the pinned sha256 sums
# below and copied in, so the runtime image carries no download tooling.

# Builder CLI versions (see packages/server/src/build/{nixpacks,railpack,buildpacks}.ts).
ARG NIXPACKS_VERSION=1.41.0
ARG RAILPACK_VERSION=0.46.2
ARG PACK_VERSION=0.41.0
# sha256 of each release tarball. Railpack (checksums.txt) and pack (*.sha256) publish theirs;
# Nixpacks publishes none, so its sums were taken from the release assets when the version was pinned.
ARG NIXPACKS_SHA256_AMD64=0f55de7874507b9cf7502113120bd96f2ab6979f78d10eaf2eb2ade9207b3af6
ARG NIXPACKS_SHA256_ARM64=912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39
ARG RAILPACK_SHA256_AMD64=95342c705a29a0bed31108d03726dbdfb9d4e128464926e13430ce2cf3ebca6c
ARG RAILPACK_SHA256_ARM64=0b78b33ae8c3331a8442a0956959dea3b5febda0de1525d8c088c7544c779984
ARG PACK_SHA256_AMD64=bfe7d0d2db7516eb1dd3d17a001746cd11e5ac2263f097ca43987fe32f69ed30
ARG PACK_SHA256_ARM64=a8748679a55805b80571da062e4743aec09b4ddcc91239be39298a8062d25fe4
# Docker's buildx and compose, built by .github/workflows/plugins.yml with libraries newer than their own releases have.
ARG PLUGINS_RELEASE=plugins-0.39.1-5.8.1-3
ARG BUILDX_SHA256_AMD64=63ee95d263db1c44ba42eca3acc535885b155b1d91b30d10c689272622194e6b
ARG BUILDX_SHA256_ARM64=65971d3fdb5984d0c4b7e83e5313fe15eb09ed67244dad1bf1ae4f8edc2bb378
ARG COMPOSE_SHA256_AMD64=3c8c9800fb1bdba7b1bcc5485ed0dd44eee31e4e0d4ffbdd9b3c565649d3a13d
ARG COMPOSE_SHA256_ARM64=9dc3ef9ff8ca6040220ca7717bb8cf43cbb68fe10e6f9ad9a9b2ea2ebf6829ed
# Build identity: the git commit and time this image was made from. The panel compares the commit with the
# tracked branch to offer updates; empty for an ad-hoc build (then any published commit counts as newer).
ARG PLOY_COMMIT=
ARG PLOY_BUILT_AT=

FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/cli/package.json packages/cli/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

FROM deps AS web
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/web packages/web
COPY packages/cli packages/cli
# The dashboard, and the torex command line the panel hands out (one file, served at /cli/torex.mjs).
RUN npm --workspace @ploy/web run build && npm --workspace @ploy/cli run build

# Builder CLIs: musl/static Linux builds for the target architecture, verified before extraction.
FROM node:26-alpine AS tools
ARG TARGETARCH
ARG NIXPACKS_VERSION
ARG RAILPACK_VERSION
ARG PACK_VERSION
ARG NIXPACKS_SHA256_AMD64
ARG NIXPACKS_SHA256_ARM64
ARG RAILPACK_SHA256_AMD64
ARG RAILPACK_SHA256_ARM64
ARG PACK_SHA256_AMD64
ARG PACK_SHA256_ARM64
ARG PLUGINS_RELEASE
ARG BUILDX_SHA256_AMD64
ARG BUILDX_SHA256_ARM64
ARG COMPOSE_SHA256_AMD64
ARG COMPOSE_SHA256_ARM64
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) nix_arch=x86_64;  rp_arch=x86_64; pack_arch=linux;       nix_sha="$NIXPACKS_SHA256_AMD64"; rp_sha="$RAILPACK_SHA256_AMD64"; pack_sha="$PACK_SHA256_AMD64"; buildx_sha="$BUILDX_SHA256_AMD64"; compose_sha="$COMPOSE_SHA256_AMD64" ;; \
      arm64) nix_arch=aarch64; rp_arch=arm64;  pack_arch=linux-arm64; nix_sha="$NIXPACKS_SHA256_ARM64"; rp_sha="$RAILPACK_SHA256_ARM64"; pack_sha="$PACK_SHA256_ARM64"; buildx_sha="$BUILDX_SHA256_ARM64"; compose_sha="$COMPOSE_SHA256_ARM64" ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    mkdir -p /out; \
    wget -qO /tmp/nixpacks.tgz "https://github.com/railwayapp/nixpacks/releases/download/v${NIXPACKS_VERSION}/nixpacks-v${NIXPACKS_VERSION}-${nix_arch}-unknown-linux-musl.tar.gz"; \
    echo "${nix_sha}  /tmp/nixpacks.tgz" | sha256sum -c -; \
    tar -xzf /tmp/nixpacks.tgz -C /out nixpacks; \
    wget -qO /tmp/railpack.tgz "https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/railpack-v${RAILPACK_VERSION}-${rp_arch}-unknown-linux-musl.tar.gz"; \
    echo "${rp_sha}  /tmp/railpack.tgz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tgz -C /out railpack; \
    wget -qO /tmp/pack.tgz "https://github.com/buildpacks/pack/releases/download/v${PACK_VERSION}/pack-v${PACK_VERSION}-${pack_arch}.tgz"; \
    echo "${pack_sha}  /tmp/pack.tgz" | sha256sum -c -; \
    tar -xzf /tmp/pack.tgz -C /out pack; \
    mkdir /out/plugins; \
    for plugin in buildx compose; do wget -qO "/out/plugins/docker-$plugin" "https://github.com/To-Rex/TorexPloy/releases/download/${PLUGINS_RELEASE}/docker-$plugin-${TARGETARCH}"; done; \
    echo "${buildx_sha}  /out/plugins/docker-buildx" | sha256sum -c -; \
    echo "${compose_sha}  /out/plugins/docker-compose" | sha256sum -c -; \
    chmod 755 /out/nixpacks /out/railpack /out/pack /out/plugins/*

FROM node:26-alpine AS runtime
# docker CLI + buildx drive BuildKit builds; git fetches sources; openssh reaches remote servers.
# The upgrade takes the security fixes Alpine published after the base image was made. Whoever builds passes the day,
# or the build cache would keep answering with the packages of the first build.
ARG PLOY_PACKAGES_AS_OF=
RUN echo "Packages as of ${PLOY_PACKAGES_AS_OF:-now}" && apk upgrade --no-cache && apk add --no-cache docker-cli git openssh-client tini ca-certificates
# nixpacks and railpack (Railway's builders) and pack (Heroku/Paketo buildpacks) run as CLIs here.
COPY --from=tools /out/nixpacks /out/railpack /out/pack /usr/local/bin/
COPY --from=tools /out/plugins/ /usr/libexec/docker/cli-plugins/
WORKDIR /app
ENV NODE_ENV=production \
    PLOY_DATA_DIR=/var/lib/torexploy \
    PLOY_PORT=3000 \
    PLOY_RUN_DIR=/run/torexploy
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/cli/package.json packages/cli/
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund --workspace @ploy/server --workspace @ploy/shared
# Nothing here runs npm any more, and what is not there cannot have holes.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY packages/shared/src packages/shared/src
COPY packages/server/src packages/server/src
COPY --from=web /app/packages/web/dist packages/web/dist
COPY --from=web /app/packages/cli/dist packages/cli/dist
# The licence, and the notices of everything shipped alongside (Apache-2.0 asks for its text to travel with the binary).
COPY LICENSE THIRD_PARTY_NOTICES.md ./
RUN find packages -name '*.test.ts' -delete && mkdir -p /var/lib/torexploy /run/torexploy && chmod 700 /var/lib/torexploy /run/torexploy

ARG PLOY_COMMIT
ARG PLOY_BUILT_AT
ENV PLOY_COMMIT=${PLOY_COMMIT} \
    PLOY_BUILT_AT=${PLOY_BUILT_AT}
LABEL org.opencontainers.image.title="TorexPloy" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/To-Rex/TorexPloy" \
      org.opencontainers.image.revision="${PLOY_COMMIT}" \
      org.opencontainers.image.created="${PLOY_BUILT_AT}"

VOLUME /var/lib/torexploy
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "packages/server/src/main.ts"]
