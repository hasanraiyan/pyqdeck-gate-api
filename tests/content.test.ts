import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { migrate } from '@/db/migrate';
import { seededDb } from './test-db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: ReturnType<typeof createApp>;
let close: () => Promise<void>;
let db: Awaited<ReturnType<typeof seededDb>>['db'];

beforeAll(async () => {
  const seeded = await seededDb();
  db = seeded.db;
  close = () => seeded.pg.close();
  app = createApp({ db });
}, 60_000);
afterAll(() => close());

const get = (url: string) => request(app).get(`/api/v1${url}`);

describe('papers and editions', () => {
  it('lists the papers', async () => {
    const res = await get('/papers');
    expect(res.status).toBe(200);
    expect(res.body.data.map((p: Json) => p.code)).toEqual(['CS', 'EC', 'ME']);
    expect(res.body.data[0]).toEqual({
      id: 'p_cs',
      code: 'CS',
      name: 'Computer Science and Information Technology',
    });
  });

  it('lists the editions of a paper, newest year first', async () => {
    const res = await get('/papers/CS');
    expect(res.body.data.map((e: Json) => e.year)).toEqual([2026, 2025]);
  });

  it('reports published marks without question or answer content', async () => {
    const res = await get('/papers/CS/weightage');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-version']).toBeTruthy();
    expect(res.body.data.years.map((row: Json) => row.year)).toEqual([2025, 2026]);
    const edition = res.body.data.editions.find((e: Json) => e.editionId === 'ed_cs_2025');
    const types: { marks: number; questions: number }[] = Object.values(edition.types);
    expect(types.reduce((n, t) => n + t.questions, 0)).toBe(10);
    expect(
      (Object.values(edition.subjectMarks) as number[]).reduce((n, v) => n + v, 0),
    ).toBeCloseTo(types.reduce((n, t) => n + t.marks, 0));
    expect(JSON.stringify(res.body)).not.toMatch(/"answer"|"correctOptions"|"content"|"solution"/);
    expect((await get('/papers/XX/weightage')).status).toBe(404);
  });

  it('returns an edition with its marking scheme', async () => {
    const res = await get('/editions/ed_cs_2025');
    expect(res.body.data).toMatchObject({
      id: 'ed_cs_2025',
      paperCode: 'CS',
      durationMinutes: 180,
      totalQuestions: 10,
    });
    const rule = res.body.data.markingScheme.rules[0];
    expect(rule.negativeMarks).toBeCloseTo(1 / 3, 6);
    expect(typeof rule.negativeMarks).toBe('number');
  });

  it('answers 404 for an unknown paper or edition', async () => {
    expect((await get('/papers/XX')).status).toBe(404);
    expect((await get('/editions/nope')).status).toBe(404);
    expect((await get('/papers/XX')).body.error.code).toBe('NOT_FOUND');
  });
});

describe('syllabus', () => {
  it('lists versions newest first, with the PDF link', async () => {
    const res = await get('/papers/CS/syllabus/versions');
    expect(res.body.data.map((v: Json) => v.id)).toEqual(['sv_cs_v2026', 'sv_cs_v2023']);
    expect(res.body.data[0].document.officialUrl).toMatch(/^https:/);
  });

  it('returns the latest version by default and a chosen one on request', async () => {
    expect((await get('/papers/CS/syllabus')).body.data.version.id).toBe('sv_cs_v2026');
    const old = await get('/papers/CS/syllabus?version=sv_cs_v2023');
    expect(old.body.data.version.id).toBe('sv_cs_v2023');
    expect((await get('/papers/CS/syllabus?version=nope')).status).toBe(404);
  });

  it('counts questions on the server for the years of the version', async () => {
    // Totals must match the questions endpoint with the same years.
    const syllabus = (await get('/papers/CS/syllabus?version=sv_cs_v2023')).body.data;
    const subjects = syllabus.sections.flatMap((s: Json) => s.subjects);
    for (const subject of subjects) {
      // The placeholder 2023 tree has no "complexity" topic, yet 2025 questions
      // are tagged with it. The subject filter is canonical (all its topics),
      // so only that one subject is allowed to differ.
      if (subject.id === 'algorithms') {
        expect(subject.questionCount).toBe(2);
        continue;
      }
      const list = await get(
        `/questions?paper=CS&subject=${subject.id}&yearFrom=2023&yearTo=2025&limit=100`,
      );
      expect(subject.questionCount, subject.id).toBe(list.body.meta.total);
      for (const topic of subject.topics) {
        const byTopic = await get(
          `/questions?paper=CS&topic=${topic.id}&yearFrom=2023&yearTo=2025&limit=100`,
        );
        expect(topic.questionCount, topic.id).toBe(byTopic.body.meta.total);
      }
    }
    // The 2026 version only sees 2026 questions.
    const latest = (await get('/papers/CS/syllabus')).body.data;
    const all = latest.sections.flatMap((s: Json) => s.subjects) as Json[];
    expect(Math.max(...all.map((s) => s.questionCount))).toBeLessThanOrEqual(10);
  });

  it('flags a subject that is in more than one paper as shared', async () => {
    const syllabus = (await get('/papers/CS/syllabus')).body.data;
    const flags = syllabus.sections.flatMap((s: Json) => s.subjects).map((s: Json) => s.shared);
    expect(flags.every((f: unknown) => typeof f === 'boolean')).toBe(true);
    const seed = JSON.parse(
      readFileSync(path.join(__dirname, '../seed/syllabus.json'), 'utf8'),
    ) as Record<string, Json>;
    const papersOf = (id: string) =>
      Object.entries(seed)
        .filter(([, e]) =>
          Object.values<Json>(e.trees).some((t) =>
            t.sections.some((s: Json) => s.subjects.some((x: Json) => x.id === id)),
          ),
        )
        .map(([code]) => code);
    for (const s of syllabus.sections.flatMap((x: Json) => x.subjects)) {
      expect(s.shared, s.id).toBe(papersOf(s.id).length > 1);
    }
  });

  it('keeps topics with no questions, at 0', async () => {
    const syllabus = (await get('/papers/ME/syllabus')).body.data;
    const topics = syllabus.sections
      .flatMap((s: Json) => s.subjects)
      .flatMap((s: Json) => s.topics);
    expect(topics.length).toBeGreaterThan(0);
    for (const t of topics) expect(typeof t.questionCount).toBe('number');
  });

  it('includes opt-in yearFrom and yearTo per subject only when expand=years is passed', async () => {
    const plain = (await get('/papers/CS/syllabus')).body.data;
    const plainSubjects = plain.sections.flatMap((s: Json) => s.subjects) as Json[];
    for (const s of plainSubjects) {
      expect(s).not.toHaveProperty('yearFrom');
      expect(s).not.toHaveProperty('yearTo');
    }

    const expanded = (await get('/papers/CS/syllabus?expand=years')).body.data;
    const expandedSubjects = expanded.sections.flatMap((s: Json) => s.subjects) as Json[];
    expect(expandedSubjects.length).toBeGreaterThan(0);
    for (const s of expandedSubjects) {
      expect(s).toHaveProperty('yearFrom');
      expect(s).toHaveProperty('yearTo');
      const allYears = await get(`/questions?paper=CS&subject=${s.id}&limit=100`);
      const years = (allYears.body.data as Json[]).map((q) => q.edition.year as number);
      if (years.length === 0) {
        expect(s.yearFrom, s.id).toBeNull();
        expect(s.yearTo, s.id).toBeNull();
      } else {
        expect(s.yearFrom, s.id).toBe(Math.min(...years));
        expect(s.yearTo, s.id).toBe(Math.max(...years));
      }
    }
  });
});

describe('questions', () => {
  it('paginates, newest year first then paper then number', async () => {
    const res = await get('/questions?limit=25');
    expect(res.body.meta).toEqual({ page: 1, limit: 25, total: 60, totalPages: 3 });
    const keys = res.body.data.map(
      (q: Json) => [q.edition.year, q.paper.code, q.originalNumber] as const,
    );
    const sorted = [...keys].sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]) || a[2] - b[2]);
    expect(keys).toEqual(sorted);
    expect((await get('/questions?limit=25&page=3')).body.data).toHaveLength(10);
  });

  it('uses limit 20 by default and rejects more than 100', async () => {
    expect((await get('/questions')).body.meta.limit).toBe(20);
    const res = await get('/questions?limit=101');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it('filters and combines with AND', async () => {
    const byPaper = await get('/questions?paper=CS,EC&limit=100');
    expect(new Set(byPaper.body.data.map((q: Json) => q.paper.code))).toEqual(
      new Set(['CS', 'EC']),
    );
    const both = await get('/questions?paper=CS&year=2025&type=MSQ&limit=100');
    expect(both.body.data.length).toBeGreaterThan(0);
    for (const q of both.body.data) {
      expect([q.paper.code, q.edition.year, q.type]).toEqual(['CS', 2025, 'MSQ']);
    }
    const multi = await get('/questions?paper=CS&year=2025,2026&type=MCQ,MSQ&marks=1,2&limit=100');
    expect(multi.status).toBe(200);
    expect(multi.body.data.length).toBeGreaterThan(0);
    for (const q of multi.body.data) {
      expect(q.paper.code).toBe('CS');
      expect([2025, 2026]).toContain(q.edition.year);
      expect(['MCQ', 'MSQ']).toContain(q.type);
      expect([1, 2]).toContain(q.marks);
    }
    expect((await get('/questions?year=notanumber')).status).toBe(400);
    expect((await get('/questions?marks=0')).status).toBe(400);
    const range = await get('/questions?paper=CS&yearFrom=2026&yearTo=2026&limit=100');
    expect(range.body.meta.total).toBe(10);
    expect((await get('/questions?edition=ed_cs_2025')).body.meta.total).toBe(10);
    expect((await get('/editions/ed_cs_2025/questions')).body.meta.total).toBe(10);
    expect(
      (await get('/questions?marks=2&paper=CS&year=2025&limit=100')).body.data,
    ).not.toHaveLength(0);
  });

  it('never returns an answer or solution', async () => {
    const list = await get('/questions?limit=100');
    for (const q of list.body.data) {
      expect(Object.keys(q)).not.toContain('correctOptions');
      expect(Object.keys(q)).not.toContain('answer');
      expect(JSON.stringify(q)).not.toContain('correctOptions');
    }
  });

  it('combines subjects without duplicates and respects the other filters', async () => {
    const ids = async (subjects: string) => {
      const res = await get(`/questions?paper=CS&year=2025&subject=${subjects}&limit=100`);
      expect(res.status).toBe(200);
      return res.body.data.map((q: Json) => q.id) as string[];
    };
    const first = await ids('algorithms');
    const second = await ids('engineering-mathematics');
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    const both = await ids('algorithms,engineering-mathematics');
    expect(both.sort()).toEqual([...new Set([...first, ...second])].sort());
    expect((await get('/questions?subject=,')).status).toBe(400);
  });

  it('filters by several topics at once (any of them)', async () => {
    const one = await get('/questions?topic=sorting-searching&limit=100');
    const two = await get('/questions?topic=sorting-searching,complexity&limit=100');
    const union = new Set(
      [...(await get('/questions?topic=complexity&limit=100')).body.data, ...one.body.data].map(
        (q: Json) => q.id,
      ),
    );
    expect(two.body.meta.total).toBe(union.size);
  });

  it('opens a subject badge with the same questions it counted', async () => {
    const syllabus = (await get('/papers/CS/syllabus?version=sv_cs_v2023')).body.data;
    const algorithms = syllabus.sections
      .flatMap((s: Json) => s.subjects)
      .find((s: Json) => s.id === 'algorithms');
    const ids = algorithms.topics.map((t: Json) => t.id).join(',');
    const list = await get(`/questions?paper=CS&topic=${ids}&yearFrom=2023&yearTo=2025&limit=100`);
    expect(list.body.meta.total).toBe(algorithms.questionCount);
  });

  it('keeps the shape of the mock questions', async () => {
    const mock = JSON.parse(
      readFileSync(path.join(__dirname, '../seed/questions.json'), 'utf8'),
    ) as Json[];
    const one = mock.find((q) => q.id === 'q_cs_2025_02')!;
    const res = await get('/questions/q_cs_2025_02');
    expect(res.body.data).toEqual(one);
  });

  it('returns all 60 questions exactly as seeded', async () => {
    const mock = JSON.parse(
      readFileSync(path.join(__dirname, '../seed/questions.json'), 'utf8'),
    ) as Json[];
    const res = await get('/questions?limit=100');
    const byId = new Map(res.body.data.map((q: Json) => [q.id, q]));
    expect(byId.size).toBe(60);
    for (const q of mock) expect(byId.get(q.id), q.id).toEqual(q);
  });

  it('answers 404 for an unknown question', async () => {
    expect((await get('/questions/nope')).status).toBe(404);
  });
});

describe('answers', () => {
  it('returns one answer', async () => {
    const res = await get('/questions/q_cs_2025_06/answer');
    expect(res.body.data).toMatchObject({
      questionId: 'q_cs_2025_06',
      type: 'MSQ',
      correctOptions: ['A', 'C'],
    });
    const nat = await get('/questions/q_cs_2025_08/answer');
    expect(nat.body.data.numeric).toEqual({ min: 11.9, max: 12.1 });
  });

  it('returns the whole answer key of an edition, in question order', async () => {
    const res = await get('/editions/ed_cs_2025/answer-key');
    expect(res.body.data).toHaveLength(10);
    expect(res.body.data[0].questionId).toBe('q_cs_2025_01');
    expect((await get('/editions/nope/answer-key')).status).toBe(404);
  });

  it('matches the seeded answers', async () => {
    const mock = JSON.parse(
      readFileSync(path.join(__dirname, '../seed/answers.json'), 'utf8'),
    ) as Record<string, Json>;
    for (const [id, answer] of Object.entries(mock)) {
      const res = await get(`/questions/${id}/answer`);
      expect(res.body.data, id).toEqual(answer);
    }
  });
});

describe('solutions', () => {
  it('returns hints easiest first and the worked solution', async () => {
    const hints = await get('/questions/q_cs_2025_01/hints');
    expect(hints.body.data.map((h: Json) => h.position)).toEqual([1, 2]);
    expect(hints.body.data[0].content[0].text).toContain('what is given');
    const solution = await get('/questions/q_cs_2025_01/solution');
    expect(solution.body.data).toMatchObject({ questionId: 'q_cs_2025_01', version: 1 });
    expect(solution.body.data.content.at(-1).text).toBe('Therefore the correct option is A.');
  });

  it('answers an empty list for hints and 404 for a missing solution', async () => {
    expect((await get('/questions/q_cs_2025_04/hints')).body.data).toEqual([]);
    expect((await get('/questions/q_cs_2025_04/solution')).status).toBe(404);
    expect((await get('/questions/nope/hints')).status).toBe(404);
    expect((await get('/questions/nope/solution')).status).toBe(404);
  });
});

describe('documents and assets', () => {
  it('lists the documents of an edition', async () => {
    const res = await get('/editions/ed_cs_2025/documents');
    expect(res.body.data.map((d: Json) => d.kind)).toEqual(['question_paper', 'answer_key']);
    expect(res.body.data[0]).toMatchObject({
      id: 'doc_cs_2025_qp',
      officialUrl: expect.any(String),
    });
  });

  it('returns the syllabus document of a version', async () => {
    const res = await get('/syllabus-versions/sv_cs_v2026/documents');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].kind).toBe('syllabus');
    expect((await get('/syllabus-versions/nope/documents')).status).toBe(404);
  });

  it('only redirects a download to the official link', async () => {
    const res = await get('/documents/doc_cs_2025_qp/download');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://example.org/gate/2025/CS.pdf');
    expect((await get('/documents/nope/download')).status).toBe(404);
  });

  it('resolves an asset', async () => {
    const res = await get('/assets/ast_mock_diagram');
    expect(res.body.data).toMatchObject({ id: 'ast_mock_diagram', width: 320, height: 180 });
    expect(res.body.data.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/static\/images\/diagram\.svg$/);
    expect((await get('/assets/nope')).status).toBe(404);
    const file = await request(app).get('/static/images/diagram.svg');
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toContain('svg');
  });
});

describe('migrations', () => {
  it('does not run twice', async () => {
    expect(await migrate(db)).toEqual([]);
  });
});
