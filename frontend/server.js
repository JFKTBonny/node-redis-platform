'use strict';

const express    = require('express');
const Redis      = require('ioredis');
const promClient = require('prom-client');
const log        = require('./src/lib/logger');
const httpLogger = require('./src/middlewares/logger');
const routes     = require('./src/routes');
const { isRedisUnavailable } = require('./src/utils/errors');

// ── Prometheus metrics ────────────────────────────────────────────────────────
const register = new promClient.Registry();
promClient.collectDefaultMetrics({ register });

const httpRequestDuration = new promClient.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5],
  registers: [register],
});
const httpRequestsTotal = new promClient.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status'],
  registers: [register],
});

// ── Redis client ──────────────────────────────────────────────────────────────
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  lazyConnect         : true,
  retryStrategy       : (times) => Math.min(times * 100, 3000),
  maxRetriesPerRequest: 3,
  enableReadyCheck    : true,
  connectTimeout      : 5000,
  commandTimeout      : Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 2000,
});

redis.on('ready',        () => log.info('redis ready'));
redis.on('error',        (err) => log.error({ err: err.message }, 'redis error'));
redis.on('reconnecting', () => log.warn('redis reconnecting'));

// ── Express app ───────────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');

let shuttingDown = false;

app.use(httpLogger);

// Prometheus timing middleware. The `route` label is the matched route
// template (e.g. /api/items/:id), never the raw URL, so label cardinality
// stays bounded no matter what paths clients request.
// `req.mountPath` is recorded on the way into a sub-router because Express
// resets req.baseUrl when an error leaves the router, before 'finish' fires.
app.use((req, res, next) => {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = req.route ? `${req.mountPath ?? req.baseUrl}${req.route.path}` : 'unmatched';
    end({ method: req.method, route, status_code: res.statusCode });
    httpRequestsTotal.inc({ method: req.method, route, status: res.statusCode });
  });
  next();
});

app.use(express.json({ limit: '100kb' }));

// ── Health / readiness probes ─────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

app.get('/ready', async (_req, res) => {
  if (shuttingDown) {
    return res.status(503).json({ status: 'shutting down' });
  }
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
const recordMountPath = (req, _res, next) => { req.mountPath = req.baseUrl; next(); };
app.use('/api', recordMountPath, routes(redis));

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Global error handler ──────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  let status = err.status || err.statusCode || 500;
  if (status === 500 && isRedisUnavailable(err)) {
    status = 503;
    res.set('Retry-After', '5');
  }

  if (status >= 500) {
    req.log.error({ err }, 'request failed');
  }

  // Never leak internal error details on 5xx; 4xx messages are meant for clients.
  const message = status === 503 ? 'Service temporarily unavailable'
    : status >= 500 ? 'Internal server error'
      : err.message;
  res.status(status).json({ error: message });
});

// ── Server start (only when run directly, not when required by tests) ─────────
const startServer = async () => {
  // Don't block startup on Redis: in Kubernetes there is no start ordering, so
  // the app may come up first. ioredis keeps retrying (retryStrategy) and
  // /ready returns 503 until Redis answers, so no traffic arrives before then.
  redis.connect().catch((err) => log.warn({ err: err.message }, 'redis not reachable yet, retrying'));
  const PORT = process.env.PORT || 3000;
  const server = app.listen(PORT, () => {
    log.info({ port: Number(PORT) }, 'server listening');
  });

  // ── Graceful shutdown ───────────────────────────────────────────────────────
  // 1. fail readiness so the Service stops routing new traffic here,
  // 2. stop accepting connections and let in-flight requests finish,
  // 3. close Redis. A hard exit fires if this takes longer than 10 s.
  const shutdown = (signal) => {
    if (shuttingDown) { return; }
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(async () => {
      try {
        await redis.quit();
      } catch (err) {
        log.warn({ err: err.message }, 'redis quit failed');
      }
      log.info('server closed');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  return server;
};

if (require.main === module) {
  startServer().catch((err) => {
    log.fatal({ err }, 'failed to start');
    process.exit(1);
  });
}

// Export app (no port binding) and redis client for test teardown
module.exports = { app, redis, startServer };
