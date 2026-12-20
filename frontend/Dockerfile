# syntax=docker/dockerfile:1

# ── Stage 1: production deps only ─────────────────────────────────────────────
FROM node:20-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ── Stage 2: development (hot-reload via nodemon) ─────────────────────────────
FROM node:20-alpine AS development
WORKDIR /app
COPY package*.json ./
RUN npm ci && npm cache clean --force
COPY . .
EXPOSE 3000
CMD ["npm", "run", "dev"]

# ── Stage 3: test (lint + jest; needs a Docker socket for testcontainers) ─────
FROM development AS test
CMD ["sh", "-c", "npm run lint && npm test"]

# ── Stage 4: production ───────────────────────────────────────────────────────
FROM node:20-alpine AS production

ARG VCS_REF=unknown
ARG BUILD_DATE=unknown

# tini: proper PID 1 (signal forwarding + zombie reaping)
RUN apk add --no-cache tini

WORKDIR /app
ENV NODE_ENV=production

# Runs as the image's built-in non-root `node` user (uid/gid 1000).
# k8s/base/deployment.yaml pins runAsUser/runAsGroup to the same id.
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node src ./src

USER 1000:1000
EXPOSE 3000

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]

LABEL org.opencontainers.image.title="node-redis-frontend" \
      org.opencontainers.image.description="Node.js + Redis microservice" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}"
