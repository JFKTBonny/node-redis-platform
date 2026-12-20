'use strict';

const { Router } = require('express');
const { v4: uuidv4 } = require('uuid');
const { createError, asyncHandler } = require('../utils/errors');

const KEY_PREFIX  = 'items:';
const DEFAULT_TTL = 3600;              // seconds
const MAX_TTL     = 30 * 24 * 3600;    // 30 days
const MAX_NAME    = 256;
const SCAN_COUNT  = 200;
const MGET_CHUNK  = 500;

// ── Validation ────────────────────────────────────────────────────────────────
const validateName = (name) => {
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME) {
    throw createError(400, `\`name\` must be a non-empty string of at most ${MAX_NAME} characters`);
  }
};

const parseTtl = (ttl) => {
  if (ttl === undefined) { return undefined; }
  const n = Number(ttl);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TTL) {
    throw createError(400, `\`ttl\` must be an integer between 1 and ${MAX_TTL} seconds`);
  }
  return n;
};

const parseStored = (id, raw) => {
  try {
    return { id, ...JSON.parse(raw) };
  } catch {
    return null; // a foreign/corrupt value under our prefix — skip it, don't 500
  }
};

/**
 * @param {import('ioredis').Redis} redis
 * @returns {Router}
 */
module.exports = (redis) => {
  const router = Router();

  // Non-blocking key listing (SCAN, never KEYS: KEYS blocks Redis for O(N)).
  const scanKeys = () => new Promise((resolve, reject) => {
    const keys = [];
    redis.scanStream({ match: `${KEY_PREFIX}*`, count: SCAN_COUNT })
      .on('data', (batch) => keys.push(...batch))
      .on('end', () => resolve([...new Set(keys)])) // SCAN may return duplicates
      .on('error', reject);
  });

  // GET /api/items  — list all items
  router.get('/items', asyncHandler(async (_req, res) => {
    const keys = await scanKeys();
    const items = [];
    for (let i = 0; i < keys.length; i += MGET_CHUNK) {
      const chunk  = keys.slice(i, i + MGET_CHUNK);
      const values = await redis.mget(...chunk);
      values.forEach((v, j) => {
        if (v === null) { return; } // expired between SCAN and MGET
        const item = parseStored(chunk[j].slice(KEY_PREFIX.length), v);
        if (item) { items.push(item); }
      });
    }
    res.json(items);
  }));

  // GET /api/items/:id  — fetch single item
  router.get('/items/:id', asyncHandler(async (req, res) => {
    const raw  = await redis.get(`${KEY_PREFIX}${req.params.id}`);
    const item = raw && parseStored(req.params.id, raw);
    if (!item) { throw createError(404, 'Item not found'); }
    res.json(item);
  }));

  // POST /api/items  — create item
  router.post('/items', asyncHandler(async (req, res) => {
    const { name, value, ttl } = req.body || {};
    validateName(name);
    if (value === undefined) { throw createError(400, '`value` is required'); }
    const expiry = parseTtl(ttl) ?? DEFAULT_TTL;

    const id        = uuidv4();
    const createdAt = new Date().toISOString();
    await redis.set(`${KEY_PREFIX}${id}`, JSON.stringify({ name, value, createdAt }), 'EX', expiry);
    res.status(201).json({ id, name, value, createdAt, ttl: expiry });
  }));

  // PUT /api/items/:id  — update item (only `name`, `value`, `ttl` are writable)
  router.put('/items/:id', asyncHandler(async (req, res) => {
    const { name, value, ttl } = req.body || {};
    if (name === undefined && value === undefined && ttl === undefined) {
      throw createError(400, 'Provide at least one of `name`, `value`, `ttl`');
    }
    if (name !== undefined) { validateName(name); }
    const expiry = parseTtl(ttl);

    const key = `${KEY_PREFIX}${req.params.id}`;
    const raw = await redis.get(key);
    const existing = raw && parseStored(req.params.id, raw);
    if (!existing) { throw createError(404, 'Item not found'); }

    const updated = {
      name     : name  !== undefined ? name  : existing.name,
      value    : value !== undefined ? value : existing.value,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };

    // XX: only if it still exists (don't resurrect a key deleted/expired in
    // the meantime). KEEPTTL: preserve the remaining TTL unless a new one is given.
    const ok = expiry
      ? await redis.set(key, JSON.stringify(updated), 'EX', expiry, 'XX')
      : await redis.set(key, JSON.stringify(updated), 'KEEPTTL', 'XX');
    if (ok === null) { throw createError(404, 'Item not found'); }

    res.json({ id: req.params.id, ...updated });
  }));

  // DELETE /api/items/:id  — remove item
  router.delete('/items/:id', asyncHandler(async (req, res) => {
    const deleted = await redis.del(`${KEY_PREFIX}${req.params.id}`);
    if (!deleted) { throw createError(404, 'Item not found'); }
    res.status(204).send();
  }));

  return router;
};
