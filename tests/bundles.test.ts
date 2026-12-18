import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { seededDb } from './test-db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: ReturnType<typeof createApp>;
let db: Awaited<ReturnType<typeof seededDb>>['db'];
let close: () => Promise<void>;

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();
  app = createApp({ db, cacheTtlMs: 60_000 });
}, 60_000);
afterAll(() => close());

const get = (url: string) => request(app).get(`/api/v1${url}`);

/** A question that shows an image, found through the ordinary list. */
async function questionWithImage(): Promise<Json> {
  const res = await get('/questions?limit=100');
  const found = (res.body.data as Json[]).find((q) => JSON.stringify(q).includes('"assetId"'));
  expect(found, 'the seed has a question with an image').toBeDefined();
  return found;
}

describe('GET /bootstrap', () => {
  it('returns the papers and, per paper, what the first screens need', async () => {
    const res = await get('/bootstrap');
    expect(res.status).toBe(200);
    const { contentVersion, papers, byPaper } = res.body.data;
    expect(contentVersion).toMatch(/^[0-9a-f]{12}$/);
    expect(papers.map((p: Json) => p.code)).toEqual(['CS', 'EC', 'ME']);
    expect(Object.keys(byPaper).sort()).toEqual(['CS', 'EC', 'ME']);
    expect(Object.keys(byPaper.CS).sort()).toEqual(['editions', 'syllabus', 'syllabusVersions']);
  });

  it('gives exactly what the separate endpoints give', async () => {
    const { body } = await get('/bootstrap?papers=CS');
    expect(Object.keys(body.data.byPaper)).toEqual(['CS']);
    expect(body.data.byPaper.CS.editions).toEqual((await get('/papers/CS')).body.data);
    expect(body.data.byPaper.CS.syllabus).toEqual((await get('/papers/CS/syllabus')).body.data);
    expect(body.data.byPaper.CS.syllabusVersions).toEqual(
      (await get('/papers/CS/syllabus/versions')).body.data,
    );
    expect(body.data.papers).toEqual((await get('/papers')).body.data);

    const expanded = await get('/bootstrap?papers=CS&expand=years');
    expect(expanded.body.data.byPaper.CS.syllabus).toEqual(
      (await get('/papers/CS/syllabus?expand=years')).body.data,
    );
  });

  it('answers 404 for an unknown paper', async () => {
    expect((await get('/bootstrap?papers=CS,XX')).status).toBe(404);
  });

  it('can be revalidated with its ETag', async () => {
    const res = await get('/bootstrap?papers=CS');
    const again = await get('/bootstrap?papers=CS').set('If-None-Match', res.headers.etag!);
    expect(again.status).toBe(304);
  });
});

describe('GET /content/version', () => {
  it('is stable until the content changes, and is always revalidated', async () => {
    const a = await get('/content/version');
    expect(a.headers['cache-control']).toBe('no-cache');
    expect(a.body.data.version).toMatch(/^[0-9a-f]{12}$/);
    expect((await get('/content/version')).body.data.version).toBe(a.body.data.version);
  });

  it('changes when a paper is renamed, even though no import hash changed', async () => {
    const fresh = () => createApp({ db });
    const before = (await request(fresh()).get('/api/v1/content/version')).body.data.version;
    await db.query(`update papers set name = name || ' (renamed)' where code = 'CS'`);
    const after = (await request(fresh()).get('/api/v1/content/version')).body.data.version;
    await db.query(`update papers set name = replace(name, ' (renamed)', '') where code = 'CS'`);
    expect(after).not.toBe(before);
    expect((await request(fresh()).get('/api/v1/content/version')).body.data.version).toBe(before);
  });

  it('changes after an import, once the cache is dropped', async () => {
    const fresh = createApp({ db });
    const before = (await request(fresh).get('/api/v1/content/version')).body.data.version;
    await db.query(
      `insert into content_hashes (kind, id, hash) values ('test', 'x', 'h')
       on conflict (kind, id) do update set hash = 'h2', imported_at = now() + interval '1 hour'`,
    );
    const after = (await request(fresh).get('/api/v1/content/version')).body.data.version;
    expect(after).not.toBe(before);
    await db.query(`delete from content_hashes where kind = 'test'`);
  });
});

describe('X-Content-Version', () => {
  it('is on content answers and matches /content/version (FR-API-05)', async () => {
    const version = (await get('/content/version')).body.data.version;
    for (const url of ['/papers', '/papers/CS/syllabus', '/questions?limit=1', '/bootstrap']) {
      expect((await get(url)).headers['x-content-version'], url).toBe(version);
    }
  });

  it('is also on a 404, so an app can still see the version', async () => {
    expect((await get('/questions/does-not-exist')).headers['x-content-version']).toBeDefined();
  });
});

describe('GET /editions/:id/bundle', () => {
  it('has the edition, documents and every question, in order, with their images', async () => {
    const res = await get('/editions/ed_cs_2025/bundle');
    expect(res.status).toBe(200);
    const { edition, documents, questions, assets } = res.body.data;
    expect(edition).toEqual((await get('/editions/ed_cs_2025')).body.data);
    expect(documents).toEqual((await get('/editions/ed_cs_2025/documents')).body.data);
    const listed = (await get('/editions/ed_cs_2025/questions?limit=100')).body.data;
    expect(questions).toEqual(listed);
    expect(questions.map((q: Json) => q.originalNumber)).toEqual(
      [...questions.map((q: Json) => q.originalNumber)].sort((a: number, b: number) => a - b),
    );
    for (const q of questions) {
      for (const [, id] of JSON.stringify(q).matchAll(/"assetId":"([^"]+)"/g)) {
        expect(assets[id!], id).toMatchObject({ id });
        expect(assets[id!].url).toMatch(/^https?:\/\//);
      }
    }
  });

  it('never carries an answer', async () => {
    const res = await get('/editions/ed_cs_2025/bundle');
    expect(JSON.stringify(res.body)).not.toMatch(/correctOptions|numericExact|numericMin/);
    expect(Object.keys(res.body.data).sort()).toEqual([
      'assets',
      'documents',
      'edition',
      'questions',
    ]);
  });

  it('answers 404 for an unknown edition', async () => {
    expect((await get('/editions/nope/bundle')).status).toBe(404);
  });
});

describe('expand=assets', () => {
  it('adds the images next to data on every question endpoint, only when asked', async () => {
    const q = await questionWithImage();
    const ids = [...JSON.stringify(q).matchAll(/"assetId":"([^"]+)"/g)].map((m) => m[1]!);
    const legacy = (await get(`/questions/${q.id}`)).body;
    expect(Object.keys(legacy)).toEqual(['data']);

    const one = (await get(`/questions/${q.id}?expand=assets`)).body;
    expect(one.data).toEqual(legacy.data);
    expect(Object.keys(one.assets).sort()).toEqual([...new Set(ids)].sort());
    expect(one.assets[ids[0]!].url).toMatch(/^https?:\/\//);
    // The same asset the separate endpoint gives (each request gets its own test port).
    const port = (u: string) => u.replace(/:\d+/, '');
    const separate = (await get(`/assets/${ids[0]}`)).body.data;
    expect({ ...one.assets[ids[0]!], url: port(one.assets[ids[0]!].url) }).toEqual({
      ...separate,
      url: port(separate.url),
    });

    const list = (await get('/questions?limit=100&expand=assets')).body;
    expect(Object.keys(list).sort()).toEqual(['assets', 'data', 'meta']);
    const edition = (await get('/editions/ed_cs_2025/questions?expand=assets')).body;
    expect(edition.assets).toBeDefined();
    expect(edition.data).toEqual((await get('/editions/ed_cs_2025/questions')).body.data);
  });

  it('does not change which questions match or how they are cached', async () => {
    const plain = (await get('/questions?limit=3')).body;
    const expanded = (await get('/questions?limit=3&expand=assets')).body;
    expect(expanded.data).toEqual(plain.data);
    expect(expanded.meta).toEqual(plain.meta);
  });

  it('ignores an extra it does not know', async () => {
    const res = await get('/questions?limit=3&expand=nothing');
    expect(Object.keys(res.body)).toEqual(['data', 'meta']);
  });
});

describe('GET /batch/questions', () => {
  it('returns the questions in the order asked and skips unknown ids', async () => {
    const all = (await get('/questions?limit=100')).body.data as Json[];
    const [a, b, c] = [all[2]!, all[0]!, all[1]!];
    const res = await get(`/batch/questions?ids=${a.id},missing,${b.id},${c.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([a, b, c]);
    expect(Object.keys(res.body)).toEqual(['data']);
  });

  it('can add the images', async () => {
    const q = await questionWithImage();
    const res = await get(`/batch/questions?ids=${q.id}&expand=assets`);
    expect(Object.keys(res.body.assets).length).toBeGreaterThan(0);
  });

  it('rejects an empty or oversized list', async () => {
    expect((await get('/batch/questions')).status).toBe(400);
    expect((await get('/batch/questions?ids=')).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => `q${i}`).join(',');
    expect((await get(`/batch/questions?ids=${many}`)).status).toBe(400);
  });
});

describe('GET /batch/answers', () => {
  it('returns the same answers as the answer key, in the order asked', async () => {
    const key = (await get('/editions/ed_cs_2025/answer-key')).body.data as Json[];
    const wanted = [key[2]!, key[0]!, key[1]!];
    const res = await get(`/batch/answers?ids=${wanted.map((a) => a.questionId).join(',')},nope`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(wanted);
  });

  it('rejects a missing or oversized list', async () => {
    expect((await get('/batch/answers')).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => `q${i}`).join(',');
    expect((await get(`/batch/answers?ids=${many}`)).status).toBe(400);
  });
});

describe('warming', () => {
  it('fills the caches so the syllabus is read from memory', async () => {
    const warmed = createApp({ db, cacheTtlMs: 60_000 });
    await warmed.warm();
    let queries = 0;
    const counting = {
      query: (text: string, params?: unknown[]) => {
        queries++;
        return db.query(text, params);
      },
      transaction: db.transaction.bind(db),
    };
    const app2 = createApp({ db: counting as typeof db, cacheTtlMs: 60_000 });
    await app2.warm();
    const afterWarm = queries;
    await request(app2).get('/api/v1/papers/CS/syllabus');
    await request(app2).get('/api/v1/papers/CS');
    expect(queries).toBe(afterWarm);
  });

  it('does not throw when the database is down', async () => {
    const broken = createApp({
      db: {
        query: () => Promise.reject(new Error('down')),
        transaction: () => Promise.reject(new Error('down')),
      },
    });
    await expect(broken.warm()).resolves.toBeUndefined();
  });
});
