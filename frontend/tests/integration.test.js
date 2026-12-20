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
  process.env.REDIS_COMMAND_TIMEOUT_MS = '500';

  // Import AFTER env is set; destructure app and redis client
  ({ app, redis } = require('../server'));

  // server.js does not connect on require — connect explicitly
  await redis.connect();
}, 60_000);

afterAll(async () => {
  // Let ioredis finish closing so Jest can exit cleanly. After the outage test
  // the client is mid-reconnect and never emits 'end'; ioredis then holds a
  // 2 s socket-destroy timer (disconnectTimeout), so cap the wait just above it.
  if (redis && redis.status !== 'end') {
    const ended = new Promise((resolve) => redis.once('end', resolve));
    redis.disconnect();
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 2_100))]);
  }
  await redisContainer?.stop().catch(() => {}); // may already be stopped by the outage test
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
    expect(res.body.ttl).toBe(60);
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
    expect(res.body.map((i) => i.id)).toContain(createdId);
  });

  it('PUT /api/items/:id — updates the item and keeps its TTL', async () => {
    const res = await supertest(app)
      .put(`/api/items/${createdId}`)
      .send({ value: 99 });

    expect(res.status).toBe(200);
    expect(res.body.value).toBe(99);
    expect(res.body.name).toBe('test-item');
    expect(res.body.updatedAt).toBeTruthy();

    const ttl = await redis.ttl(`items:${createdId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('PUT /api/items/:id — ignores fields other than name/value/ttl', async () => {
    const before = await supertest(app).get(`/api/items/${createdId}`);
    const res = await supertest(app)
      .put(`/api/items/${createdId}`)
      .send({ value: 100, createdAt: '1970-01-01T00:00:00.000Z', id: 'hijack' });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(createdId);
    expect(res.body.createdAt).toBe(before.body.createdAt);
  });

  it('DELETE /api/items/:id — removes the item', async () => {
    const res = await supertest(app).delete(`/api/items/${createdId}`);
    expect(res.status).toBe(204);
  });

  it('GET /api/items/:id — 404 after deletion', async () => {
    const res = await supertest(app).get(`/api/items/${createdId}`);
    expect(res.status).toBe(404);
  });

  it('PUT /api/items/:id — 404 after deletion (does not resurrect)', async () => {
    const res = await supertest(app).put(`/api/items/${createdId}`).send({ value: 1 });
    expect(res.status).toBe(404);
    expect(await redis.exists(`items:${createdId}`)).toBe(0);
  });
});

// ── Validation ────────────────────────────────────────────────────────────────
describe('Input validation', () => {
  it.each([
    [{ value: 1 },                         'name missing'],
    [{ name: '', value: 1 },               'name empty'],
    [{ name: 42, value: 1 },               'name not a string'],
    [{ name: 'x' },                        'value missing'],
    [{ name: 'x', value: 1, ttl: -5 },     'negative ttl'],
    [{ name: 'x', value: 1, ttl: 1.5 },    'fractional ttl'],
    [{ name: 'x', value: 1, ttl: 'abc' },  'non-numeric ttl'],
  ])('POST /api/items — 400 when %j (%s)', async (body) => {
    const res = await supertest(app).post('/api/items').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('POST /api/items — 400 on malformed JSON', async () => {
    const res = await supertest(app)
      .post('/api/items')
      .set('Content-Type', 'application/json')
      .send('{"name":');
    expect(res.status).toBe(400);
  });

  it('PUT /api/items/:id — 400 with an empty body', async () => {
    const created = await supertest(app).post('/api/items').send({ name: 'x', value: 1 });
    const res = await supertest(app).put(`/api/items/${created.body.id}`).send({});
    expect(res.status).toBe(400);
  });

  it('GET /api/items/:id — 404 for unknown id', async () => {
    const res = await supertest(app).get('/api/items/does-not-exist');
    expect(res.status).toBe(404);
  });

  it('GET /api/items — skips a corrupt value instead of failing', async () => {
    await redis.set('items:corrupt', 'not-json');
    const res = await supertest(app).get('/api/items');
    expect(res.status).toBe(200);
    expect(res.body.map((i) => i.id)).not.toContain('corrupt');
    await redis.del('items:corrupt');
  });
});

// ── Observability ─────────────────────────────────────────────────────────────
describe('Metrics and request ids', () => {
  it('labels requests by route template, not raw URL', async () => {
    await supertest(app).get('/api/items/some-random-id');
    await supertest(app).get('/no/such/path/abc123');

    const res = await supertest(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('route="/api/items/:id"');
    expect(res.text).toContain('route="unmatched"');
    // error responses (404 here) keep the full route, including the /api mount
    expect(res.text).toMatch(/route="\/api\/items\/:id",status="404"/);
    expect(res.text).not.toMatch(/route="\/items/);
    expect(res.text).not.toContain('some-random-id');
    expect(res.text).not.toContain('abc123');
  });

  it('echoes an incoming x-request-id', async () => {
    const res = await supertest(app).get('/health').set('x-request-id', 'req-123');
    expect(res.headers['x-request-id']).toBe('req-123');
  });

  it('generates an x-request-id when none is sent', async () => {
    const res = await supertest(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// ── Redis outage — must run last: it stops the container ──────────────────────
describe('When Redis is down', () => {
  beforeAll(async () => {
    await redisContainer.stop();
    redisContainer = null;
  }, 30_000);

  it('GET /ready returns 503', async () => {
    const res = await supertest(app).get('/ready');
    expect(res.status).toBe(503);
  }, 30_000);

  it('API routes return 503 (not 500) with Retry-After', async () => {
    const res = await supertest(app).get('/api/items/anything');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.error).toBe('Service temporarily unavailable');
  }, 30_000);

  it('GET /health still returns 200 (liveness must not depend on Redis)', async () => {
    const res = await supertest(app).get('/health');
    expect(res.status).toBe(200);
  });
});
