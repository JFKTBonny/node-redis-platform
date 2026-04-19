'use strict';

const { Router } = require('express');
const { v4: uuidv4 } = require('uuid');

const KEY_PREFIX = 'items:';
const DEFAULT_TTL = 3600; // seconds

/**
 * @param {import('ioredis').Redis} redis
 * @returns {Router}
 */
module.exports = (redis) => {
  const router = Router();

  // GET /api/items  — list all items
  router.get('/items', async (_req, res, next) => {
    try {
      const keys = await redis.keys(`${KEY_PREFIX}*`);
      if (!keys.length) {
        return res.json([]);
      }

      const values = await redis.mget(...keys);
      const items = values
        .map((v, i) => ({ id: keys[i].replace(KEY_PREFIX, ''), ...JSON.parse(v) }))
        .filter(Boolean);

      res.json(items);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/items/:id  — fetch single item
  router.get('/items/:id', async (req, res, next) => {
    try {
      const raw = await redis.get(`${KEY_PREFIX}${req.params.id}`);
      if (!raw) {
        return res.status(404).json({ error: 'Item not found' });
      }
      res.json({ id: req.params.id, ...JSON.parse(raw) });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/items  — create item
  router.post('/items', async (req, res, next) => {
    try {
      const { name, value, ttl } = req.body;
      if (!name || value === undefined) {
        return res.status(400).json({ error: '`name` and `value` are required' });
      }

      const id      = uuidv4();
      const payload = JSON.stringify({ name, value, createdAt: new Date().toISOString() });
      const expiry  = Number(ttl) || DEFAULT_TTL;

      await redis.set(`${KEY_PREFIX}${id}`, payload, 'EX', expiry);
      res.status(201).json({ id, name, value, ttl: expiry });
    } catch (err) {
      next(err);
    }
  });

  // PUT /api/items/:id  — update item
  router.put('/items/:id', async (req, res, next) => {
    try {
      const key = `${KEY_PREFIX}${req.params.id}`;
      const raw = await redis.get(key);
      if (!raw) {
        return res.status(404).json({ error: 'Item not found' });
      }

      const existing = JSON.parse(raw);
      const updated  = { ...existing, ...req.body, updatedAt: new Date().toISOString() };
      const ttl      = await redis.ttl(key);

      await redis.set(key, JSON.stringify(updated), 'EX', ttl > 0 ? ttl : DEFAULT_TTL);
      res.json({ id: req.params.id, ...updated });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/items/:id  — remove item
  router.delete('/items/:id', async (req, res, next) => {
    try {
      const deleted = await redis.del(`${KEY_PREFIX}${req.params.id}`);
      if (!deleted) {
        return res.status(404).json({ error: 'Item not found' });
      }
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
};
