# syntax=docker/dockerfile:1.7

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS deps

WORKDIR /app/server

COPY server/package.json server/bun.lock server/bunfig.toml ./
COPY server/vendor ./vendor
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS runtime

WORKDIR /app/server

ENV NODE_ENV=production \
    APP_ENV=production \
    PORT=5000 \
    HEALTHCHECK_PATH=/health/live \
    LOG_LEVEL=info

# hadolint ignore=DL3017,DL3018
RUN apk upgrade --no-cache \
    && apk add --no-cache tini yara

COPY --from=deps --chown=bun:bun /app/server/node_modules ./node_modules
COPY --chown=bun:bun server ./
COPY --chown=bun:bun shared/assistantCapabilities.json /app/shared/assistantCapabilities.json
COPY --chown=bun:bun config/desktopAuthLoopback.cjs /app/config/desktopAuthLoopback.cjs
COPY --chown=bun:bun config/backend-origin.json /app/config/backend-origin.json
COPY --chown=bun:bun config/security /app/config/security
RUN mkdir -p uploads /tmp/aura \
    && chown -R bun:bun uploads /tmp/aura

USER bun

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD bun -e "const path=process.env.HEALTHCHECK_PATH||'/health/live'; fetch('http://127.0.0.1:'+(process.env.PORT||5000)+path).then((response)=>{ if(!response.ok) process.exit(1); }).catch(()=>process.exit(1));"

ENTRYPOINT ["tini", "--"]
CMD ["bun", "scripts/start_api_runtime.js"]
