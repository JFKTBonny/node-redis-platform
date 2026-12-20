'use strict';

const pino = require('pino');

// One structured JSON logger for the whole process. Every line is a single
// JSON object with a `timestamp` (ISO-8601) and a string `level`, which is
// exactly what infra/efk/parsers.conf expects.
const logger = pino({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  base: { service: 'frontend' },
  timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
  formatters: {
    level: (label) => ({ level: label }),
  },
  redact: ['req.headers.authorization', 'req.headers.cookie'],
});

module.exports = logger;
