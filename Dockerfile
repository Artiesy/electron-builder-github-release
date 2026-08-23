# syntax=docker/dockerfile:1.7

# ---------- builder ----------
FROM node:22-alpine AS builder
WORKDIR /app

# Manifests first — the npm ci layer stays cached while package*.json is unchanged.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Drop dev dependencies from node_modules for the final image.
RUN npm prune --omit=dev


# ---------- runner ----------
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    RELEASES_DIR=/data

# tini for correct PID 1 / signal handling, wget for the HEALTHCHECK.
RUN apk add --no-cache tini wget

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./

# Cached releases live on a volume so they survive redeploys — a fresh container then
# serves the previous build immediately instead of 404ing until the first sync finishes.
RUN mkdir -p /data && chown -R node:node /app /data
VOLUME ["/data"]

USER node

EXPOSE 3000

# Liveness only: /healthz stays 200 even while GitHub is unreachable, so an upstream
# outage cannot get a container killed while it is happily serving its cache.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:${PORT}/healthz > /dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
