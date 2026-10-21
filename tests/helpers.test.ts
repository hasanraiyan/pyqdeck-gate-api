import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { buildPageMeta, paginationQuerySchema, toOffsetLimit } from '@/common/utils/pagination';

describe('request id', () => {
  it('generates an id and echoes it on the response', async () => {
    const res = await request(createApp()).get('/api/v1/health');

    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reuses an incoming x-request-id', async () => {
    const res = await request(createApp()).get('/api/v1/health').set('x-request-id', 'abc-123');

    expect(res.headers['x-request-id']).toBe('abc-123');
  });

  it('includes the request id in error bodies', async () => {
    const res = await request(createApp()).get('/api/v1/nope').set('x-request-id', 'abc-123');

    expect(res.body.error.requestId).toBe('abc-123');
  });
});

describe('pagination', () => {
  it('applies defaults', () => {
    expect(paginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
  });

  it('coerces strings and rejects out-of-range values', () => {
    expect(paginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });
    expect(paginationQuerySchema.safeParse({ limit: '1000' }).success).toBe(false);
    expect(paginationQuerySchema.safeParse({ page: '0' }).success).toBe(false);
  });

  it('computes offset and meta', () => {
    expect(toOffsetLimit({ page: 3, limit: 20 })).toEqual({ offset: 40, limit: 20 });
    expect(buildPageMeta({ page: 1, limit: 20 }, 45)).toEqual({
      page: 1,
      limit: 20,
      total: 45,
      totalPages: 3,
    });
    expect(buildPageMeta({ page: 1, limit: 20 }, 0).totalPages).toBe(1);
  });
});
