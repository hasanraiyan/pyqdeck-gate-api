import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { limiter } from '@/common/middlewares/rate-limit';
import { errorHandler } from '@/common/middlewares/error-handler';
import type { Db } from '@/db/db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A database that always fails, to reach the 500 path. */
const brokenDb: Db = {
  query: () => Promise.reject(new Error('connection refused')),
  transaction: () => Promise.reject(new Error('connection refused')),
};

/** Every error body is `{ error: { code, message, requestId } }`, whatever caused it. */
function expectErrorShape(res: request.Response, status: number, code?: string) {
  expect(res.status).toBe(status);
  expect(res.type).toBe('application/json');
  const { error } = res.body as Json;
  expect(Object.keys(res.body)).toEqual(['error']);
  expect(error.code).toBeTypeOf('string');
  expect(error.message).toBeTypeOf('string');
  expect(error.requestId).toBeTypeOf('string');
  expect(error.requestId).toBe(res.headers['x-request-id']);
  if (code) expect(error.code).toBe(code);
}

describe('error responses share one shape', () => {
  const app = createApp({ db: brokenDb, adminToken: 'secret' });

  it('unknown route', async () => {
    expectErrorShape(await request(app).get('/api/v1/nope'), 404, 'NOT_FOUND');
    expectErrorShape(await request(app).get('/nope'), 404, 'NOT_FOUND');
  });

  it('validation failure keeps the field details', async () => {
    const res = await request(app).get('/api/v1/questions?limit=9999');
    expectErrorShape(res, 400, 'BAD_REQUEST');
    expect(res.body.error.details.fieldErrors.limit).toBeDefined();
  });

  it('malformed JSON body', async () => {
    const res = await request(app)
      .post('/api/v1/admin/embed')
      .set('Content-Type', 'application/json')
      .send('{ not json');
    expectErrorShape(res, 400, 'BAD_REQUEST');
  });

  it('wrong admin token', async () => {
    const res = await request(app).post('/api/v1/admin/cache/clear');
    expectErrorShape(res, 401, 'UNAUTHORIZED');
  });

  it('unexpected failure hides the cause but keeps the request id', async () => {
    const res = await request(app).get('/api/v1/papers');
    expectErrorShape(res, 500, 'INTERNAL_ERROR');
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('rate limit', async () => {
    const limited = createApp({ db: brokenDb, rateLimitMax: 2 });
    await request(limited).get('/api/v1/health');
    await request(limited).get('/api/v1/health');
    const res = await request(limited).get('/api/v1/health');

    expectErrorShape(res, 429, 'RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('the search limiter answers the same way', async () => {
    const mini = express();
    mini.use(limiter({ windowMs: 60_000, limit: 1, message: 'Too many searches. Slow down.' }));
    mini.get('/', (_req, res) => res.json({ data: 1 }));
    mini.use(errorHandler);

    await request(mini).get('/');
    const res = await request(mini).get('/');
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      message: 'Too many searches. Slow down.',
    });
    expect(res.headers['retry-after']).toBeDefined();
  });
});

describe('headers a client needs', () => {
  const app = createApp({ db: brokenDb });

  it('echoes a sane X-Request-Id and makes it readable from a browser', async () => {
    const res = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://app.example')
      .set('X-Request-Id', 'abc-123');

    expect(res.headers['x-request-id']).toBe('abc-123');
    const exposed = String(res.headers['access-control-expose-headers']).toLowerCase();
    for (const h of ['x-request-id', 'retry-after']) expect(exposed).toContain(h);
  });

  it('creates an id when none is sent', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
