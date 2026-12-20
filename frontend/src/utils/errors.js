'use strict';

/**
 * Create a structured HTTP error.
 * @param {number} status  HTTP status code
 * @param {string} message Human-readable message
 */
const createError = (status, message) => {
  const err = new Error(message);
  err.status = status;
  return err;
};

/**
 * Async route wrapper — catches promise rejections and forwards to next().
 * Usage: router.get('/path', asyncHandler(async (req, res) => { ... }))
 */
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Errors ioredis raises when Redis is unreachable or too slow. These are a
// dependency outage, not a bug in this service, so they map to 503.
const REDIS_UNAVAILABLE_NAMES = new Set(['MaxRetriesPerRequestError']);
const REDIS_UNAVAILABLE_MESSAGES = [
  'Connection is closed',
  'Command timed out',
  "Stream isn't writeable",
];
const REDIS_UNAVAILABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND']);

const isRedisUnavailable = (err) =>
  REDIS_UNAVAILABLE_NAMES.has(err.name) ||
  REDIS_UNAVAILABLE_CODES.has(err.code) ||
  REDIS_UNAVAILABLE_MESSAGES.some((m) => typeof err.message === 'string' && err.message.includes(m));

module.exports = { createError, asyncHandler, isRedisUnavailable };
