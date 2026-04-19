'use strict';

const { GenericContainer } = require('testcontainers');
const supertest            = require('supertest');

let app, redis, redisContainer;

// Spin up a real Redis container before all tests
beforeAll(async () => {
  redisContainer = await new GenericContainer('redis:7-alpine')
    .withExposedPorts(6379)
    .start();

  const host = redisContainer.getHost();
  const port = redisContainer.getMappedPort(6379);
  process.env.REDIS_URL = `redis://${host}:${port}`;

  // Import AFTER env is set; destructure app and redis client
  ({ app, redis } = require('../server'));

  // Explicitly connect Redis — server.js no longer auto-connects on require
  await redis.connect();
}, 60_000);

afterAll(async () => {
  await redis?.quit();
  await redisContainer?.stop();
});

// ── Health probes ─────────────────────────────────────────────────────────────
describe('GET /health', () => {
  it('returns 200 with status ok', async () => {
    const res = await supertest(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('GET /ready', () => {
  it('returns 200 when Redis is reachable', async () => {
    const res = await supertest(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body.redis).toBe('up');
  });
});

// ── CRUD happy path ───────────────────────────────────────────────────────────
describe('Items API', () => {
  let createdId;

  it('POST /api/items — creates an item', async () => {
    const res = await supertest(app)
      .post('/api/items')
      .send({ name: 'test-item', value: 42, ttl: 60 });

    expect(res.status).toBe(201);
    expect(res.body.id).toBeTruthy();
    expect(res.body.name).toBe('test-item');
    createdId = res.body.id;
  });

  it('GET /api/items/:id — fetches the created item', async () => {
    const res = await supertest(app).get(`/api/items/${createdId}`);
    expect(res.status).toBe(200);
    expect(res.body.value).toBe(42);
  });

  it('GET /api/items — lists all items', async () => {
    const res = await supertest(app).get('/api/items');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
  });

  it('PUT /api/items/:id — updates the item', async () => {
    const res = await supertest(app)
      .put(`/api/items/${createdId}`)
      .send({ value: 99 });

    expect(res.status).toBe(200);
    expect(res.body.value).toBe(99);
  });

  it('DELETE /api/items/:id — removes the item', async () => {
    const res = await supertest(app).delete(`/api/items/${createdId}`);
    expect(res.status).toBe(204);
  });

  it('GET /api/items/:id — 404 after deletion', async () => {
    const res = await supertest(app).get(`/api/items/${createdId}`);
    expect(res.status).toBe(404);
  });
});

// ── Validation ────────────────────────────────────────────────────────────────
describe('Input validation', () => {
  it('POST /api/items — 400 when name is missing', async () => {
    const res = await supertest(app).post('/api/items').send({ value: 1 });
    expect(res.status).toBe(400);
  });

  it('GET /api/items/:id — 404 for unknown id', async () => {
    const res = await supertest(app).get('/api/items/does-not-exist');
    expect(res.status).toBe(404);
  });
});
