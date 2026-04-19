# ── Stage 1: install deps ─────────────────────────────────────────────────────
FROM node:20-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production && npm cache clean --force

# ── Stage 2: development (hot-reload via nodemon) ─────────────────────────────
FROM node:20-alpine AS development
WORKDIR /app
COPY package*.json ./
RUN npm ci && npm cache clean --force
COPY . .
EXPOSE 3000
CMD ["npm", "run", "dev"]

# ── Stage 3: test (runs jest inside container) ────────────────────────────────
FROM node:20-alpine AS test
WORKDIR /app
COPY package*.json ./
RUN npm ci && npm cache clean --force
COPY . .
CMD ["npm", "test"]

# ── Stage 4: production ───────────────────────────────────────────────────────
FROM node:20-alpine AS production
WORKDIR /app

# Security: run as non-root
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Copy only production node_modules from deps stage
COPY --from=deps /app/node_modules ./node_modules

# Copy application source
COPY src       ./src
COPY server.js ./

# Ownership
RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 3000

# Tini for proper PID 1 signal handling
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]

# Metadata
LABEL org.opencontainers.image.title="node-redis-frontend" \
      org.opencontainers.image.version="1.0.0" \
      org.opencontainers.image.description="Node.js + Redis microservice"
