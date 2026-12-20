'use strict';

const { randomUUID } = require('crypto');
const pinoHttp = require('pino-http');
const logger = require('../lib/logger');

// Structured access log: one JSON line per request, correlated by request id.
// The id is taken from an incoming `x-request-id` (e.g. set by ingress-nginx)
// or generated, and echoed back in the response header.
module.exports = pinoHttp({
  logger,
  genReqId: (req, res) => {
    const id = req.headers['x-request-id'] || randomUUID();
    res.setHeader('x-request-id', id);
    return id;
  },
  autoLogging: {
    ignore: (req) => req.url === '/health' || req.url === '/metrics',
  },
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) { return 'error'; }
    if (res.statusCode >= 400) { return 'warn'; }
    return 'info';
  },
  serializers: {
    req: (req) => ({ id: req.id, method: req.method, url: req.url, userAgent: req.headers['user-agent'] }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
});
