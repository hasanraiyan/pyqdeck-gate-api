import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { seededDb } from './test-db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: ReturnType<typeof createApp>;
let close: () => Promise<void>;
let db: Awaited<ReturnType<typeof seededDb>>['db'];

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();

  // Tag a few seeded CS questions with difficulty values for FR-CST-BE-01/03 tests.
  await db.query(`UPDATE questions SET difficulty = 'easy' WHERE id = 'q_cs_2025_01'`);
  await db.query(`UPDATE questions SET difficulty = 'medium' WHERE id = 'q_cs_2025_02'`);
  await db.query(`UPDATE questions SET difficulty = 'hard' WHERE id = 'q_cs_2025_03'`);

  app = createApp({ db });
}, 60_000);

afterAll(() => close());

describe('FR-CST-BE-01: question difficulty', () => {
  it('omits difficulty from legacy responses unless expand=difficulty is passed', async () => {
    const legacy = await request(app).get('/api/v1/questions?paper=CS');
    expect(legacy.status).toBe(200);
    for (const q of legacy.body.data as Json[]) {
      expect(q).not.toHaveProperty('difficulty');
    }

    const withDiff = await request(app).get('/api/v1/questions?paper=CS&expand=difficulty');
    expect(withDiff.status).toBe(200);
    const q1 = (withDiff.body.data as Json[]).find((q) => q.id === 'q_cs_2025_01');
    expect(q1?.difficulty).toBe('easy');

    const singleLegacy = await request(app).get('/api/v1/questions/q_cs_2025_01');
    expect(singleLegacy.status).toBe(200);
    expect(singleLegacy.body.data).not.toHaveProperty('difficulty');

    const singleWithDiff = await request(app).get(
      '/api/v1/questions/q_cs_2025_01?expand=difficulty',
    );
    expect(singleWithDiff.status).toBe(200);
    expect(singleWithDiff.body.data.difficulty).toBe('easy');
  });

  it('filters questions by comma-separated difficulty values', async () => {
    const res = await request(app).get(
      '/api/v1/questions?paper=CS&difficulty=easy,hard&expand=difficulty',
    );
    expect(res.status).toBe(200);
    expect(res.body.data.map((q: Json) => q.id).sort()).toEqual(['q_cs_2025_01', 'q_cs_2025_03']);
    expect(res.body.data.every((q: Json) => q.difficulty === 'easy' || q.difficulty === 'hard')).toBe(
      true,
    );
  });
});

describe('FR-CST-BE-03: POST /custom-tests/preview', () => {
  it('returns deterministic seeded question sets without leaking answers', async () => {
    const body = {
      papers: ['CS'],
      count: 3,
      tests: 2,
      order: 'random',
      balance: 'as_it_comes',
      seed: 'gate-seed-42',
      expand: ['difficulty', 'assets'],
    };

    const res1 = await request(app).post('/api/v1/custom-tests/preview').send(body);
    const res2 = await request(app).post('/api/v1/custom-tests/preview').send(body);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body.data.totalMatching).toBeGreaterThanOrEqual(6);
    expect(res1.body.data.tests).toHaveLength(2);
    expect(res1.body.data.tests[0].questionIds).toEqual(res2.body.data.tests[0].questionIds);
    expect(res1.body.data.tests[1].questionIds).toEqual(res2.body.data.tests[1].questionIds);
    expect(res1.body.data.tests[0].sourceEditionIds.length).toBeGreaterThan(0);
    expect(res1.body.data.tests[0].totalMarks).toBeGreaterThan(0);

    // Ensure no answer fields ever leak into preview payload
    const serialized = JSON.stringify(res1.body);
    expect(serialized).not.toMatch(/"correctOptions"|"numeric"|"answerKeyVersion"/);
  });

  it('supports adaptive difficulty order and include/exclude question id sets', async () => {
    const res = await request(app)
      .post('/api/v1/custom-tests/preview')
      .send({
        papers: ['CS'],
        includeQuestionIds: ['q_cs_2025_03', 'q_cs_2025_01', 'q_cs_2025_02'],
        excludeQuestionIds: ['q_cs_2025_02'],
        count: 5,
        tests: 1,
        order: 'adaptive',
        expand: ['difficulty'],
      });

    expect(res.status).toBe(200);
    expect(res.body.data.totalMatching).toBe(2);
    expect(res.body.data.tests).toHaveLength(1);
    expect(res.body.data.tests[0].questionIds).toEqual(['q_cs_2025_01', 'q_cs_2025_03']);
    expect(res.body.data.tests[0].questions.map((q: Json) => q.difficulty)).toEqual([
      'easy',
      'hard',
    ]);
  });

  it('balances across subjects or papers when requested and rejects invalid year ranges', async () => {
    const bad = await request(app).post('/api/v1/custom-tests/preview').send({
      papers: ['CS'],
      yearFrom: 2026,
      yearTo: 2024,
    });
    expect(bad.status).toBe(400);

    const balanced = await request(app).post('/api/v1/custom-tests/preview').send({
      papers: ['CS', 'EC'],
      count: 6,
      tests: 1,
      order: 'sequential',
      balance: 'equal_per_paper',
    });
    expect(balanced.status).toBe(200);
    expect(balanced.body.data.tests).toHaveLength(1);
    const papersReturned = new Set(
      (balanced.body.data.tests[0].questions as Json[]).map((q) => q.paper.code),
    );
    expect(papersReturned.size).toBe(2);
  });
});
