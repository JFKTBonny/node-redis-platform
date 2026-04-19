'use strict';

const express    = require('express');
const Redis      = require('ioredis');
const promClient = require('prom-client');
const logger     = require('./src/middlewares/logger');
const routes     = require('./src/routes');

// ── Prometheus metrics ────────────────────────────────────────────────────────
const register = new promClient.Registry();
promClient.collectDefaultMetrics({ register });

const httpRequestDuration = new promClient.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5],
});
const httpRequestsTotal = new promClient.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status'],
});
register.registerMetric(httpRequestDuration);
register.registerMetric(httpRequestsTotal);

// ── Redis client ──────────────────────────────────────────────────────────────
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  lazyConnect      : true,
  retryStrategy    : (times) => Math.min(times * 100, 3000),
  maxRetriesPerRequest: 3,
  enableReadyCheck : true,
});

redis.on('connect',   () => console.log('[redis] connected'));
redis.on('error',     (err) => console.error('[redis] error', err.message));
redis.on('reconnecting', () => console.log('[redis] reconnecting…'));

// ── Express app ───────────────────────────────────────────────────────────────
const app = express();

app.use(express.json());
app.use(logger);

// Prometheus timing middleware
app.use((req, res, next) => {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = req.route?.path || req.path;
    end({ method: req.method, route, status_code: res.statusCode });
    httpRequestsTotal.inc({ method: req.method, route, status: res.statusCode });
  });
  next();
});

// ── Health / readiness probes ─────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

app.get('/ready', async (_req, res) => {
  try {
    await redis.ping();
    res.json({ status: 'ready', redis: 'up' });
  } catch (err) {
    res.status(503).json({ status: 'not ready', redis: 'down', error: err.message });
  }
});

// ── Metrics endpoint ──────────────────────────────────────────────────────────
app.get('/metrics', async (_req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

// ── Application routes ────────────────────────────────────────────────────────
app.use('/api', routes(redis));

// ── Global error handler ──────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[error]', err.message);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

// ── Server start (only when run directly, not when required by tests) ─────────
const startServer = async () => {
  await redis.connect();
  const PORT = process.env.PORT || 3000;
  const server = app.listen(PORT, () => {
    console.log(`[server] listening on port ${PORT}`);
  });

  // ── Graceful shutdown ───────────────────────────────────────────────────────
  const shutdown = async (signal) => {
    console.log(`[server] ${signal} received — shutting down`);
    server.close(async () => {
      await redis.quit();
      console.log('[server] closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  return server;
};

if (require.main === module) {
  startServer().catch((err) => {
    console.error('[server] failed to start', err);
    process.exit(1);
  });
}

// Export app (no port binding) and redis client for test teardown
module.exports = { app, redis, startServer };
