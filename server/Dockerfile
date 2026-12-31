# syntax=docker/dockerfile:1.7

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS deps

WORKDIR /app

RUN apk upgrade --no-cache

COPY server/package.json server/bun.lock server/bunfig.toml ./
COPY server/vendor ./vendor
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=5000

# hadolint ignore=DL3018
RUN apk upgrade --no-cache \
    && apk add --no-cache aws-cli yara

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun server ./
COPY --chown=bun:bun shared/assistantCapabilities.json /shared/assistantCapabilities.json
COPY --chown=bun:bun config/desktopAuthLoopback.cjs /config/desktopAuthLoopback.cjs
COPY --chown=bun:bun config/backend-origin.json /config/backend-origin.json
# server/config/cryptoPolicy.js resolves this at /config/security; without the
# copy the runtime silently falls back to policyVersion "unavailable".
COPY --chown=bun:bun config/security/post-quantum-policy.json /config/security/post-quantum-policy.json
RUN mkdir -p uploads && chown -R bun:bun /app

EXPOSE 5000

USER bun

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5000) + '/health/live').then((response) => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1));"

CMD ["bun", "scripts/start_api_runtime.js"]
