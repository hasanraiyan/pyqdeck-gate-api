import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { EmbedJob } from '@/modules/search/embed-job';
import type { Embedder } from '@/modules/search/embeddings';
import { seededDb } from './test-db';

const TOKEN = 'a-long-enough-admin-token';
const embedder: Embedder = {
  model: 'fake',
  embedQuery: async () => [1, 0],
  embedDocuments: async (texts) => texts.map(() => [1, 0]),
};

let db: Awaited<ReturnType<typeof seededDb>>['db'];
let close: () => Promise<void>;
let job: EmbedJob;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();
  job = new EmbedJob(db, embedder);
  app = createApp({ db, embedder, embedJob: job, adminToken: TOKEN, cacheTtlMs: 60_000 });
}, 60_000);
afterAll(() => close());

describe('admin endpoints', () => {
  it('are off without a token', async () => {
    const off = createApp({ db, embedder });
    const res = await request(off).post('/api/v1/admin/cache/clear');
    expect(res.status).toBe(404);
  });

  it('reject a missing or wrong token', async () => {
    expect((await request(app).post('/api/v1/admin/cache/clear')).status).toBe(401);
    const wrong = await request(app)
      .post('/api/v1/admin/cache/clear')
      .set('Authorization', 'Bearer nope');
    expect(wrong.status).toBe(401);
  });

  it('clear the read caches so new content shows at once', async () => {
    await request(app).get('/api/v1/papers');
    await db.query(
      `update papers set name = 'Cleared' where code = (select code from papers limit 1)`,
    );
    const stale = await request(app).get('/api/v1/papers');
    expect(JSON.stringify(stale.body)).not.toContain('Cleared');
    const res = await request(app)
      .post('/api/v1/admin/cache/clear')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    const fresh = await request(app).get('/api/v1/papers');
    expect(JSON.stringify(fresh.body)).toContain('Cleared');
  });

  it('start one embed sync in the background and report it', async () => {
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const [a, b] = await Promise.all([
      request(app).post('/api/v1/admin/embed').set(auth),
      request(app).post('/api/v1/admin/embed').set(auth),
    ]);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    await job.run(); // joins the running one
    const status = await request(app).get('/api/v1/admin/embed').set(auth);
    expect(status.body.data.running).toBe(false);
    expect(status.body.data.summary.total).toBeGreaterThan(0);
  });
});

describe('EmbedJob', () => {
  it('never runs two syncs at once and records a failure', async () => {
    let calls = 0;
    const failing: Embedder = {
      ...embedder,
      embedDocuments: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        throw new Error('provider down');
      },
    };
    await db.query('delete from question_embeddings');
    const j = new EmbedJob(db, failing);
    const runs = [j.run(), j.run()];
    await expect(Promise.all(runs)).rejects.toThrow('provider down');
    expect(calls).toBe(1);
    expect(j.status()).toMatchObject({ running: false, error: 'provider down' });
  });
});
