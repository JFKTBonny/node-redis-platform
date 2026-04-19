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

module.exports = { createError, asyncHandler };
