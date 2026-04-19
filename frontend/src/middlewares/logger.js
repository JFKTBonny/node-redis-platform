'use strict';

const morgan = require('morgan');

// Output structured JSON logs so Fluent Bit can parse without extra rules
morgan.token('body',     (req) => JSON.stringify(req.body));
morgan.token('reqId',    (req) => req.headers['x-request-id'] || '-');

const format = JSON.stringify({
  timestamp  : ':date[iso]',
  requestId  : ':reqId',
  method     : ':method',
  url        : ':url',
  status     : ':status',
  duration_ms: ':response-time',
  bytes      : ':res[content-length]',
  userAgent  : ':user-agent',
});

module.exports = morgan(format, {
  skip: (req) => req.path === '/health' || req.path === '/metrics',
  stream: {
    write: (msg) => process.stdout.write(msg.trim() + '\n'),
  },
});
