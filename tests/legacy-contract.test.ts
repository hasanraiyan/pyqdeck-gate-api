import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { seededDb } from './test-db';

/**
 * The contract of every endpoint that already-published Android builds call.
 *
 * Old apps cannot be updated, so these shapes must never change: no key may be added,
 * removed or renamed here, and no status code may move. New features go into NEW
 * endpoints or behind an opt-in query parameter (see docs/API-COMPAT.md). If one of
 * these tests fails, the change is not backward compatible.
 */

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: ReturnType<typeof createApp>;
let close: () => Promise<void>;

beforeAll(async () => {
  const seeded = await seededDb();
  close = () => seeded.pg.close();
  app = createApp({ db: seeded.db });
}, 60_000);
afterAll(() => close());

const get = (url: string) => request(app).get(`/api/v1${url}`);
const keys = (o: Json) => Object.keys(o).sort();

const EDITION_KEYS = [
  'durationMinutes',
  'id',
  'markingScheme',
  'organisingInstitute',
  'paperCode',
  'session',
  'totalMarks',
  'totalQuestions',
  'year',
];
const QUESTION_KEYS = [
  'content',
  'edition',
  'id',
  'marks',
  'negativeMarks',
  'options',
  'originalNumber',
  'paper',
  'topics',
  'type',
  'version',
];

describe('legacy contract: envelopes', () => {
  it('wraps a single object or a plain list in { data } only', async () => {
    for (const url of ['/papers', '/papers/CS', '/editions/ed_cs_2025']) {
      const res = await get(url);
      expect(res.status, url).toBe(200);
      expect(keys(res.body), url).toEqual(['data']);
    }
  });

  it('wraps a paged list in { data, meta } with the four page numbers', async () => {
    for (const url of ['/questions', '/editions/ed_cs_2025/questions']) {
      const res = await get(url);
      expect(keys(res.body), url).toEqual(['data', 'meta']);
      expect(keys(res.body.meta), url).toEqual(['limit', 'page', 'total', 'totalPages']);
    }
  });

  it('answers errors with { error: { code, message, requestId } }', async () => {
    const res = await get('/questions/does-not-exist');
    expect(res.status).toBe(404);
    expect(keys(res.body)).toEqual(['error']);
    expect(keys(res.body.error)).toEqual(['code', 'message', 'requestId']);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('keeps the status codes the app maps (404 missing, 400 invalid)', async () => {
    expect((await get('/papers/XX')).status).toBe(404);
    expect((await get('/editions/nope')).status).toBe(404);
    expect((await get('/questions?limit=1000')).status).toBe(400);
    expect((await get('/questions?type=XYZ')).status).toBe(400);
  });
});

describe('legacy contract: content shapes', () => {
  it('papers', async () => {
    const res = await get('/papers');
    for (const p of res.body.data) expect(keys(p)).toEqual(['code', 'id', 'name']);
  });

  it('editions', async () => {
    const res = await get('/papers/CS');
    for (const e of res.body.data) expect(keys(e)).toEqual(EDITION_KEYS);
    expect(keys((await get('/editions/ed_cs_2025')).body.data)).toEqual(EDITION_KEYS);
  });

  it('syllabus versions and the syllabus tree', async () => {
    const versions = await get('/papers/CS/syllabus/versions');
    for (const v of versions.body.data) {
      expect(keys(v).filter((k) => k !== 'document')).toEqual([
        'fromYear',
        'id',
        'label',
        'toYear',
      ]);
    }
    const res = await get('/papers/CS/syllabus');
    const s = res.body.data;
    expect(keys(s)).toEqual(['paper', 'sections', 'version']);
    expect(keys(s.paper)).toEqual(['code', 'name']);
    expect(keys(s.sections[0])).toEqual(['name', 'officialCode', 'subjects']);
    const subject = s.sections[0].subjects[0];
    expect(keys(subject)).toEqual(['id', 'name', 'questionCount', 'shared', 'topics']);
    expect(keys(subject.topics[0])).toEqual(['id', 'name', 'questionCount', 'subtopics']);
  });

  it('questions never carry an answer and keep their keys', async () => {
    const res = await get('/questions?limit=100');
    expect(res.body.data.length).toBeGreaterThan(0);
    for (const q of res.body.data) {
      expect(keys(q).filter((k) => k !== 'source')).toEqual(QUESTION_KEYS);
      expect(keys(q.paper)).toEqual(['code', 'name']);
      expect(keys(q.edition)).toEqual(['id', 'session', 'year']);
      expect(JSON.stringify(q)).not.toMatch(/correctOptions|numericExact|"answer"/);
      for (const t of q.topics) expect(keys(t)).toEqual(['id', 'name', 'subject']);
    }
    const one = await get(`/questions/${res.body.data[0].id}`);
    expect(keys(one.body.data).filter((k) => k !== 'source')).toEqual(QUESTION_KEYS);
  });

  it('answers', async () => {
    const key = await get('/editions/ed_cs_2025/answer-key');
    expect(key.body.data.length).toBeGreaterThan(0);
    for (const a of key.body.data) {
      const base = ['answerKeyVersion', 'questionId', 'type'];
      const allowed =
        a.type === 'NAT' ? [...base, 'numeric', 'precision', 'unit'] : [...base, 'correctOptions'];
      expect(allowed).toEqual(expect.arrayContaining(keys(a)));
      expect(keys(a)).toEqual(expect.arrayContaining(base));
    }
    const one = await get(`/questions/${key.body.data[0].questionId}/answer`);
    expect(one.body.data).toEqual(key.body.data[0]);
  });

  it('documents and assets', async () => {
    const docs = await get('/editions/ed_cs_2025/documents');
    for (const d of docs.body.data) {
      expect(keys(d).filter((k) => k !== 'sourcePageUrl')).toEqual([
        'id',
        'kind',
        'officialUrl',
        'title',
      ]);
    }
    const asset = await get('/assets/ast_mock_diagram');
    expect(keys(asset.body.data)).toEqual(['altText', 'height', 'id', 'url', 'width']);
    expect(asset.body.data.url).toMatch(/^https?:\/\//);
  });

  it('does not add new keys to legacy responses unless asked', async () => {
    const list = await get('/questions?limit=5');
    expect(keys(list.body)).toEqual(['data', 'meta']);
    const one = await get(`/questions/${list.body.data[0].id}`);
    expect(keys(one.body)).toEqual(['data']);
  });
});
