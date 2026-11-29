# syntax=docker/dockerfile:1
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-alpine AS target-bun

FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}-alpine AS build
WORKDIR /build

COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src/ ./src/

# Reuse the target image's Bun binary without running it under emulation.
ARG TARGETOS
ARG TARGETARCH
RUN --mount=from=target-bun,source=/usr/local/bin/bun,target=/target-bun \
    case "$TARGETOS/$TARGETARCH" in \
      linux/amd64) target=bun-linux-x64-musl ;; \
      linux/arm64) target=bun-linux-arm64-musl ;; \
      *) echo "Unsupported platform: $TARGETOS/$TARGETARCH" >&2; exit 1 ;; \
    esac && \
    bun build ./src/index.tsx --compile --target="$target" \
      --compile-executable-path=/target-bun --format=esm --bytecode \
      --define 'process.env.NODE_ENV="production"' \
      --sourcemap=linked --outfile=/out/koreader-sync && \
    mkdir /out/data

FROM scratch
WORKDIR /app

# The standalone musl executable still needs a few Alpine shared libraries.
COPY --from=target-bun /lib/ld-musl-*.so.1 /lib/
COPY --from=target-bun /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /usr/lib/
COPY --from=target-bun /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=target-bun /bin/busybox /bin/busybox
COPY --from=build /out/koreader-sync ./
COPY --from=build --chown=1000:1000 /out/data ./data/
COPY public/ ./public/

ENV NODE_ENV=production
USER 1000:1000
EXPOSE 3000/tcp
HEALTHCHECK --interval=5m --timeout=3s \
  CMD ["/bin/busybox", "sh", "-c", "exec /bin/busybox wget -q -Y off -O /dev/null \"http://127.0.0.1:${PORT:-3000}/health\""]
ENTRYPOINT ["/app/koreader-sync"]
