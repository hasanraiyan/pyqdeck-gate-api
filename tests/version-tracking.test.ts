import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import {
  ClientVersionStore,
  LEGACY,
  MAX_VERSION_LABELS,
  OTHER,
  versionLabel,
} from '@/common/metrics/client-version-store';
import { formatMetrics, readMetrics } from '@/cli/metrics';
import { AppConfigRepository } from '@/modules/app-config/app-config.repository';
import { policyVersion } from '@/modules/app-config/app-config.schema';
import { seededDb } from './test-db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Awaited<ReturnType<typeof seededDb>>['db'];
let close: () => Promise<void>;

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();
}, 60_000);
afterAll(() => close());

beforeEach(async () => {
  await db.query('delete from api_metric_days');
  await db.query(`update app_config set min_app_version = '', recommended_app_version = ''`);
});

describe('versionLabel (FR-VER-03)', () => {
  it.each([
    ['1.6.3', '1.6.3'],
    [' 1.6.3 ', '1.6.3'],
    ['0.0.1', '0.0.1'],
    [undefined, LEGACY],
    ['', LEGACY],
    ['abc', LEGACY],
    ['1.6', LEGACY],
    ['1.6.3-beta', LEGACY],
    ['v1.6.3', LEGACY],
    ['1.6.3, 1.6.4', LEGACY],
    ['99999.1.1', LEGACY],
    ['1.6.3\n', '1.6.3'],
    ['<script>alert(1)</script>', LEGACY],
    [['1.6.3', '1.6.4'], LEGACY],
    [163, LEGACY],
  ])('%j -> %s', (header, label) => {
    expect(versionLabel(header)).toBe(label);
  });
});

describe('counting requests', () => {
  const rows = async () =>
    (
      await db.query<Json>(
        'select day::text, total::text, by_version, by_endpoint from api_metric_days',
      )
    ).rows;

  it('counts under the announced version, legacy without one, and writes on flush', async () => {
    const app = createApp({ db });
    await request(app).get('/api/v1/papers').set('X-App-Version', '1.6.3').set('X-App-Build', '10');
    await request(app).get('/api/v1/papers').set('X-App-Version', '1.6.3');
    await request(app).get('/api/v1/papers/CS');
    await request(app).get('/api/v1/papers').set('X-App-Version', 'garbage');
    expect(await rows()).toEqual([]); // nothing is written per request (NFR-VER-01)

    expect(await app.flushMetrics()).toBe(4);
    const [row] = await rows();
    expect(Number(row.total)).toBe(4);
    expect(row.by_version).toEqual({ '1.6.3': 2, legacy: 2 });
    expect(row.by_endpoint).toEqual({ 'GET /papers': 3, 'GET /papers/:code': 1 });
  });

  it('adds up over several flushes', async () => {
    const app = createApp({ db });
    await request(app).get('/api/v1/papers').set('X-App-Version', '1.6.3');
    await app.flushMetrics();
    await request(app).get('/api/v1/papers').set('X-App-Version', '1.6.3');
    await request(app).get('/api/v1/papers').set('X-App-Version', '1.7.0');
    await app.flushMetrics();
    const [row] = await rows();
    expect(Number(row.total)).toBe(3);
    expect(row.by_version).toEqual({ '1.6.3': 2, '1.7.0': 1 });
  });

  it('does not count /health, /health/db or the docs (FR-VER-04)', async () => {
    const app = createApp({ db });
    await request(app).get('/api/v1/health');
    await request(app).get('/api/v1/health/db');
    await request(app).get('/api/v1/openapi.json');
    await request(app).get('/api/v1/docs');
    expect(await app.flushMetrics()).toBe(0);
  });

  it('counts error answers by route pattern, never by id (NFR-VER-03)', async () => {
    const app = createApp({ db });
    await request(app).get('/api/v1/questions/secret-id-123').set('X-App-Version', '1.6.3');
    await request(app).get('/api/v1/nope/at/all');
    await app.flushMetrics();
    const [row] = await rows();
    expect(Object.keys(row.by_endpoint).sort()).toEqual(['GET /questions/:id', 'GET unmatched']);
    expect(JSON.stringify(row)).not.toContain('secret-id-123');
  });

  it('is advisory: the answer is the same with, without or with a wrong header (D-37, NFR-VER-04)', async () => {
    const app = createApp({ db });
    const plain = await request(app).get('/api/v1/papers/CS');
    for (const header of ['1.6.3', '0.0.1', 'garbage', '']) {
      const res = await request(app).get('/api/v1/papers/CS').set('X-App-Version', header);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(plain.body);
      // The header is not echoed back (NFR-VER-07).
      expect(JSON.stringify(res.headers).toLowerCase()).not.toContain('x-app-version');
    }
  });

  it('allows the version headers in CORS (NFR-VER-06)', async () => {
    const res = await request(createApp({ db }))
      .options('/api/v1/papers')
      .set('Origin', 'https://example.com')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'x-app-version,x-app-build');
    expect(res.headers['access-control-allow-headers']?.toLowerCase()).toContain('x-app-version');
    expect(res.headers['access-control-allow-headers']?.toLowerCase()).toContain('x-app-build');
  });
});

describe('ClientVersionStore', () => {
  it('counts per UTC day', async () => {
    let now = new Date('2026-10-22T23:59:00Z');
    const store = new ClientVersionStore(() => now);
    store.record('1.6.3', 'GET /papers');
    now = new Date('2026-10-23T00:01:00Z');
    store.record('1.6.3', 'GET /papers');
    await store.flush(db);
    const { rows } = await db.query<Json>(
      'select day::text, total::text from api_metric_days order by day',
    );
    expect(rows).toEqual([
      { day: '2026-10-22', total: '1' },
      { day: '2026-10-23', total: '1' },
    ]);
  });

  it('caps distinct version labels at 50 and counts the rest as other (NFR-VER-02)', async () => {
    const store = new ClientVersionStore();
    for (let i = 0; i < 70; i++) store.record(`1.0.${i}`, 'GET /papers');
    await store.flush(db);
    const [row] = (await db.query<Json>('select by_version from api_metric_days')).rows;
    const labels = Object.keys(row.by_version);
    expect(labels).toHaveLength(MAX_VERSION_LABELS + 1);
    expect(row.by_version[OTHER]).toBe(20);
    expect(Object.values<number>(row.by_version).reduce((a, b) => a + b, 0)).toBe(70);
  });

  it('keeps the counts when a flush fails and writes them next time (FR-VER-05)', async () => {
    const store = new ClientVersionStore();
    store.record('1.6.3', 'GET /papers');
    const broken = {
      query: () => Promise.reject(new Error('down')),
      transaction: () => Promise.reject(new Error('down')),
    };
    await expect(store.flush(broken as unknown as typeof db)).rejects.toThrow('down');
    store.record('1.6.3', 'GET /papers');
    expect(store.pendingTotal()).toBe(2);
    expect(await store.flush(db)).toBe(2);
    expect(store.pendingTotal()).toBe(0);
  });

  it('two instances flushing the same new day add up instead of overwriting', async () => {
    const a = new ClientVersionStore();
    const b = new ClientVersionStore();
    for (let i = 0; i < 3; i++) a.record('1.6.3', 'GET /papers');
    for (let i = 0; i < 4; i++) b.record('1.6.3', 'GET /papers');
    b.record('1.7.0', 'GET /papers/:code');
    await Promise.all([a.flush(db), b.flush(db)]);
    const [row] = (await db.query<Json>('select total::text, by_version from api_metric_days'))
      .rows;
    expect(Number(row.total)).toBe(8);
    expect(row.by_version).toEqual({ '1.6.3': 7, '1.7.0': 1 });
  });

  it('flushes nothing when nothing was counted', async () => {
    expect(await new ClientVersionStore().flush(db)).toBe(0);
  });
});

describe('GET /app-config (FR-VER-07)', () => {
  it('is empty by default, which means no policy', async () => {
    const res = await request(createApp({ db })).get('/api/v1/app-config');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { minAppVersion: '', recommendedAppVersion: '' } });
    expect(res.headers['cache-control']).toContain('max-age=60');
  });

  it('serves what the CLI sets, changing only the values given', async () => {
    const repo = new AppConfigRepository(db);
    await repo.set({ minAppVersion: '1.6.0' });
    await repo.set({ recommendedAppVersion: '1.7.0' });
    const res = await request(createApp({ db })).get('/api/v1/app-config');
    expect(res.body.data).toEqual({ minAppVersion: '1.6.0', recommendedAppVersion: '1.7.0' });
    await repo.set({ minAppVersion: '' });
    expect((await repo.get()).minAppVersion).toBe('');
    expect((await repo.get()).recommendedAppVersion).toBe('1.7.0');
  });

  it('accepts only x.y.z or empty', () => {
    for (const ok of ['', '1.6.3', '10.0.0'])
      expect(policyVersion.safeParse(ok).success).toBe(true);
    for (const bad of ['1.6', 'v1.6.3', '1.6.3-beta', 'abc', ' 1.6.3'])
      expect(policyVersion.safeParse(bad).success, bad).toBe(false);
  });
});

describe('pnpm gate metrics (FR-VER-06)', () => {
  it('summarises per day and per version, newest first, with the legacy share', async () => {
    const store = new ClientVersionStore();
    for (const v of ['1.6.3', '1.6.3', '1.10.0', '1.7.0', LEGACY]) store.record(v, 'GET /papers');
    await store.flush(db);
    const summary = await readMetrics(db, 7);
    expect(summary.total).toBe(5);
    expect(summary.byVersion.map((v) => v.version)).toEqual(['1.10.0', '1.7.0', '1.6.3', LEGACY]);
    expect(summary.legacyShare).toBeCloseTo(0.2);
    const text = formatMetrics(summary);
    expect(text).toContain('1.10.0');
    expect(text).toContain('legacy): 20.0%');
  });

  it('says so when nothing was counted', async () => {
    expect(formatMetrics(await readMetrics(db, 7))).toBe('No requests counted yet.');
  });
});
