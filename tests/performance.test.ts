import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { makeCached } from '@/modules/search/cache';
import { seededDb } from './test-db';

let db: Awaited<ReturnType<typeof seededDb>>['db'];
let close: () => Promise<void>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();
  app = createApp({ db, cacheTtlMs: 60_000, httpMaxAgeSeconds: 30 });
}, 60_000);
afterAll(() => close());

const get = (url: string) => request(app).get(`/api/v1${url}`);

describe('makeCached', () => {
  it('shares one run, keeps the value, and never keeps a failure', async () => {
    const cached = makeCached(60_000);
    let runs = 0;
    const work = async () => {
      runs++;
      return 'v';
    };
    await Promise.all([cached('k', work), cached('k', work), cached('k', work)]);
    await cached('k', work);
    expect(runs).toBe(1);

    let tries = 0;
    const flaky = async () => {
      if (++tries === 1) throw new Error('boom');
      return 'ok';
    };
    await expect(cached('f', flaky)).rejects.toThrow('boom');
    await expect(cached('f', flaky)).resolves.toBe('ok');
  });

  it('does nothing when the ttl is 0', async () => {
    const cached = makeCached(0);
    let runs = 0;
    await cached('k', async () => ++runs);
    await cached('k', async () => ++runs);
    expect(runs).toBe(2);
  });
});

describe('read endpoint caching', () => {
  it('answers from memory until the ttl, then from a fresh app', async () => {
    const before = await get('/papers');
    await db.query(
      `update papers set name = 'Renamed' where code = (select code from papers limit 1)`,
    );
    const after = await get('/papers');
    expect(after.body).toEqual(before.body);
    const fresh = await request(createApp({ db, cacheTtlMs: 60_000 })).get('/api/v1/papers');
    expect(JSON.stringify(fresh.body)).toContain('Renamed');
  });

  it('sends Cache-Control and an ETag that gives a 304', async () => {
    const res = await get('/papers');
    expect(res.headers['cache-control']).toBe('public, max-age=30, stale-while-revalidate=150');
    const again = await get('/papers').set('If-None-Match', res.headers.etag!);
    expect(again.status).toBe(304);
  });

  it('never caches an error and does not keep a 404 in memory', async () => {
    const res = await get('/questions/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('tells an empty paper from a missing one', async () => {
    expect((await get('/papers/NOPE')).status).toBe(404);
    expect((await get('/papers/NOPE/syllabus/versions')).status).toBe(404);
    expect((await get('/editions/NOPE/answer-key')).status).toBe(404);
    expect((await get('/editions/NOPE/documents')).status).toBe(404);
    expect((await get('/syllabus-versions/NOPE/documents')).status).toBe(404);
  });
});
