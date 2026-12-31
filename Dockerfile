# Octopin in one image: core server, web UI, MCP and a browser for screenshots.
# Works with the plain `docker build`, without BuildKit, on arm64 and amd64.

# What the app runs on. Chromium and the fonts come from Debian, so nothing is downloaded at run time.
FROM node:24-bookworm-slim AS base
LABEL app=octopin
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium fonts-noto-core fonts-noto-color-emoji fonts-liberation fonts-inter fonts-roboto-unhinted \
 && rm -rf /var/lib/apt/lists/*
# The container runs as the person's own user id, which is not known here, so /data is open to any id.
# A new volume takes over this mode the first time it is mounted.
RUN mkdir -p /library /data && chmod 1777 /library /data

FROM node:24-bookworm-slim AS build
LABEL app=octopin
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build:ui && npm run build:core

FROM base
LABEL app=octopin
WORKDIR /app
# The core is one bundled file. Only playwright-core stays a package, since it looks for its own files.
COPY --from=build /app/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY samples ./samples
# HOME is /tmp because the user id has no home of its own here; Chromium needs one it can write to.
ENV NODE_ENV=production HOME=/tmp \
    OCTOPIN_BIND=0.0.0.0 OCTOPIN_APP_PORT=4860 OCTOPIN_PAGES_PORT=4861 \
    OCTOPIN_LIBRARY=/library OCTOPIN_DATA=/data OCTOPIN_CHROMIUM=/usr/bin/chromium
USER node
EXPOSE 4860 4861
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4860/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/core/main.js"]
