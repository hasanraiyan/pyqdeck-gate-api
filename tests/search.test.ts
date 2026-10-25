import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { ContentRepository } from '@/modules/content/content.repository';
import { SearchRepository } from '@/modules/search/search.repository';
import { SearchService } from '@/modules/search/search.service';
import { EmbeddingError, type Embedder } from '@/modules/search/embeddings';
import { renderQuestionText } from '@/modules/search/renderQuestionText';
import { syncEmbeddings } from '@/modules/search/sync';
import { seededDb } from './test-db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const DIM = 64;

/** Hashed bag of words, unit length: similar words give similar vectors, offline. */
function vectorOf(text: string) {
  const v = new Array<number>(DIM).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) % DIM;
    v[h]! += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

const calls = { query: 0, documents: 0 };
let down = false;
const embedder: Embedder = {
  model: 'fake',
  async embedQuery(text) {
    calls.query++;
    if (down) throw new EmbeddingError('down');
    return vectorOf(text);
  },
  async embedDocuments(texts) {
    calls.documents += texts.length;
    if (down) throw new EmbeddingError('down');
    return texts.map(vectorOf);
  },
};

let app: ReturnType<typeof createApp>;
let db: Awaited<ReturnType<typeof seededDb>>['db'];
let close: () => Promise<void>;

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();
  app = createApp({ db, embedder });
}, 60_000);
afterAll(() => close());

const get = (url: string) => request(app).get(`/api/v1${url}`);
const count = async () =>
  (await db.query<{ n: number }>('select count(*)::int as n from question_embeddings')).rows[0]!.n;

describe('renderQuestionText', () => {
  it('flattens blocks and keeps fill-in-the-blank underscores', () => {
    const text = renderQuestionText([
      { type: 'text', text: 'Fill ______ in' },
      { type: 'math', value: 'T(n) = 2T(n/2) + n' },
      { type: 'markdown', text: '**bold** `x` and $a+b$' },
      { type: 'code', value: 'int x;' },
      { type: 'table', header: ['h1', 'h2'], rows: [['a', 'b']] },
      { type: 'image', assetId: 'a1' },
    ]);
    expect(text).toBe('Fill ______ in\nT(n) = 2T(n/2) + n\nbold x and a+b\nint x;\nh1 h2\na b');
  });
});

describe('search before the index exists', () => {
  it('answers 503, not an empty list', async () => {
    const before = calls.query;
    const res = await get('/search?q=anything here&mode=semantic');
    expect(res.status).toBe(503);
    expect(res.body.error.message).toMatch(/prepared/);
    expect(calls.query).toBe(before); // no provider call is spent on a search that cannot run
  });
});

describe('sync and search', () => {
  it('indexes every published question and is a no-op the second time', async () => {
    const published = (
      await db.query<{ n: number }>(
        `select count(*)::int as n from questions where status='published'`,
      )
    ).rows[0]!.n;
    const first = await syncEmbeddings(db, embedder);
    expect(first.added).toBe(published);
    expect(await count()).toBe(published);
    const again = await syncEmbeddings(db, embedder);
    expect(again).toMatchObject({ added: 0, refreshed: 0, dropped: 0 });
  });

  it('refreshes a changed question and drops an unpublished one', async () => {
    const [a, b] = (await db.query<{ id: string }>('select id from questions order by id')).rows;
    await db.query(
      `update questions set content = '[{"type":"text","text":"brand new wording"}]' where id = $1`,
      [a!.id],
    );
    await db.query(`update questions set status = 'draft' where id = $1`, [b!.id]);
    expect(await syncEmbeddings(db, embedder)).toMatchObject({ refreshed: 1, dropped: 1 });
    await db.query(`update questions set status = 'published' where id = $1`, [b!.id]);
    expect(await syncEmbeddings(db, embedder)).toMatchObject({ added: 1 });
  });

  it('finds a question by its own wording, without answers or scores', async () => {
    const q = (
      await db.query<{ id: string; content: unknown }>(
        'select id, content from questions order by id limit 1 offset 3',
      )
    ).rows[0]!;
    const res = await get(
      `/search?q=${encodeURIComponent(renderQuestionText(q.content))}&mode=semantic`,
    );
    expect(res.status).toBe(200);
    expect(res.body.data[0].id).toBe(q.id);
    expect(res.body.meta.total).toBeGreaterThan(0);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/correctOptions|numeric|"score"/);
  });

  it('applies the filters', async () => {
    const q = (await db.query<{ content: unknown }>('select content from questions limit 1'))
      .rows[0]!;
    const text = encodeURIComponent(renderQuestionText(q.content));
    const res = await get(`/search?q=${text}&paper=ME&limit=100`);
    expect(res.status).toBe(200);
    for (const item of res.body.data as Json[]) expect(item.paper.code).toBe('ME');
  });

  it('rejects a bad query with 400', async () => {
    expect((await get('/search?q=x')).status).toBe(400);
    expect((await get('/search')).status).toBe(400);
    expect((await get('/search?q=%3F%3F%3F')).status).toBe(400);
    expect((await get(`/search?q=${'a'.repeat(201)}`)).status).toBe(400);
  });

  it('embeds the same query once, even when asked at the same time', async () => {
    const before = calls.query;
    const url = '/search?q=unique%20shared%20phrase&mode=semantic';
    await Promise.all(Array.from({ length: 5 }, () => get(url)));
    await get(url);
    expect(calls.query - before).toBe(1);
  });

  it('answers 503 when the provider is down', async () => {
    down = true;
    const res = await get('/search?q=a%20fresh%20uncached%20query&mode=semantic');
    down = false;
    expect(res.status).toBe(503);
  });

  it('lists similar questions, never the question itself', async () => {
    const id = (await db.query<{ id: string }>('select id from questions order by id limit 1'))
      .rows[0]!.id;
    const res = await get(`/questions/${id}/similar?limit=3`);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBe(3);
    expect((res.body.data as Json[]).map((q) => q.id)).not.toContain(id);
    expect((await get('/questions/nope/similar')).status).toBe(404);
  });

  it('answers 503, not an empty list, when no published question has a vector', async () => {
    await db.query(`update questions set status = 'draft'`);
    const res = await get('/search?q=nothing is published now&mode=semantic');
    await db.query(`update questions set status = 'published'`);
    expect(res.status).toBe(503);
  });

  it('lists repeated questions in other years, excluding same-year questions and source question', async () => {
    await db.query(
      `insert into editions (id, paper_code, year, total_questions, total_marks, duration_minutes, marking_scheme)
       values ('CS-2024', 'CS', 2024, 65, 100, 180, '{}'::jsonb)
       on conflict do nothing`,
    );

    const source = (
      await db.query<{ id: string; editionId: string; content: unknown }>(
        `select id, edition_id as "editionId", content from questions where status = 'published' order by id limit 1`,
      )
    ).rows[0]!;

    await db.query(
      `insert into questions (id, edition_id, original_number, type, marks, negative_marks, content, options, status, version)
       values ('q_cs_2024_dup', 'CS-2024', 1, 'MCQ', 1, 0.33, $1, '[]'::json, 'published', 1)
       on conflict do nothing`,
      [JSON.stringify(source.content)],
    );

    await db.query(
      `insert into questions (id, edition_id, original_number, type, marks, negative_marks, content, options, status, version)
       values ('q_cs_2025_same_year', '${source.editionId}', 99, 'MCQ', 1, 0.33, $1, '[]'::json, 'published', 1)
       on conflict do nothing`,
      [JSON.stringify(source.content)],
    );

    await syncEmbeddings(db, embedder);

    const res = await get(`/questions/${source.id}/repeats`);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThanOrEqual(1);
    expect(res.body.data[0].id).toBe('q_cs_2024_dup');
    expect(res.body.data[0].edition.year).toBe(2024);

    const resultIds = (res.body.data as Json[]).map((q) => q.id);
    expect(resultIds).not.toContain(source.id);
    expect(resultIds).not.toContain('q_cs_2025_same_year');

    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/correctOptions|numeric|"score"/);

    expect((await get('/questions/nope/repeats')).status).toBe(404);
  });

  it('gracefully returns empty results and enabled=false when repeats are disabled', async () => {
    const disabledApp = createApp({
      db,
      embedder,
      searchService: new SearchService(
        new SearchRepository(db),
        new ContentRepository(db),
        embedder,
        0.2,
        0.9,
        false,
      ),
    });

    const res = await request(disabledApp).get('/api/v1/questions/some_id/repeats');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.meta).toEqual({ enabled: false });
    expect(res.headers['x-feature-enabled']).toBe('false');
  });
});
