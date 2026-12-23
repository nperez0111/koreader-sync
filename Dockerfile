# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-alpine AS build
WORKDIR /build

COPY tsconfig.json server.ts ./
COPY src/ src/
COPY public/ public/
RUN bun compile --trim --no-compile-function-source \
    --disallow-code-generation-from-strings \
    ./server.ts --outfile=/out/koreader-sync && \
    mkdir /out/data

FROM scratch
WORKDIR /app
# Bun's musl build still links these three libraries dynamically.
COPY --from=build /lib/ld-musl-*.so.1 /lib/
COPY --from=build /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /usr/lib/
COPY --from=build /out/koreader-sync ./
COPY public/ public/
COPY --from=build --chown=1000:1000 /out/data ./data/

ENV NODE_ENV=production
USER 1000:1000
EXPOSE 3000
HEALTHCHECK --interval=5m --timeout=3s CMD ["/app/koreader-sync", "--healthcheck"]
ENTRYPOINT ["/app/koreader-sync"]
