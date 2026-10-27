/* eslint-disable @typescript-eslint/no-explicit-any */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import {
  contentCounts,
  importContent,
  pendingChanges,
  resetContent,
  setEditionStatus,
} from '@/content/import';
import { loadContent } from '@/content/load';
import { migrate } from '@/db/migrate';
import { pgliteDb } from './test-db';

const fixture = path.join(__dirname, 'fixtures/content');

let pg: PGlite;
let db: ReturnType<typeof pgliteDb>;

beforeAll(async () => {
  pg = new PGlite();
  db = pgliteDb(pg);
  await migrate(db);
}, 60_000);
afterAll(() => pg.close());

/** A copy of the sample folder that a test may damage. */
async function copyFixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'content-'));
  await cp(fixture, dir, { recursive: true });
  return dir;
}

async function editJson(file: string, change: (data: any) => void) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  change(data);
  await writeFile(file, JSON.stringify(data));
}

describe('loading', () => {
  it('accepts the sample folder', async () => {
    const c = await loadContent(fixture);
    expect(c.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(c.editions[0]?.id).toBe('ed_cs_2025');
    expect(c.editions[0]?.questions).toHaveLength(4);
  });

  it('expands short forms', async () => {
    const q = (await loadContent(fixture)).editions[0]!.questions;
    expect(q[0]!.content).toEqual([
      { type: 'text', text: 'Which sort is stable?' },
      { type: 'math', value: 'O(n \\log n)', display: false },
    ]);
    expect(q[0]!.options?.[1]).toEqual({
      label: 'B',
      content: [{ type: 'text', text: 'Merge sort' }],
    });
    expect(q[0]!.answer).toEqual({ options: ['B'] });
    expect(q[2]!.answer).toEqual({ exact: 2 });
  });

  it('normalises hints and the solution into blocks', async () => {
    const e = (await loadContent(fixture)).editions[0]!;
    expect(e.solutions).toEqual([
      {
        n: 1,
        hints: [
          [{ type: 'text', text: 'What does it mean for a sort to be stable?' }],
          [{ type: 'math', value: 'O(n \\log n)', display: false }],
        ],
        solution: [
          { type: 'text', text: 'Merge sort keeps equal keys in their original order.' },
          { type: 'text', text: 'Therefore the answer is B.' },
        ],
      },
      {
        n: 3,
        hints: [[{ type: 'text', text: 'Trace the pointer arithmetic.' }]],
        solution: null,
      },
    ]);
  });

  it('rejects a solution for a question that is not in the file', async () => {    const dir = await copyFixture();
    await editJson(path.join(dir, 'editions/CS-2025/solutions.json'), (s) => {
      s['99'] = { hints: ['Any hint.'] };
    });
    const errors = (await loadContent(dir)).issues.filter((i) => i.level === 'error');
    expect(errors.some((e) => e.message === 'Q99 is not in questions.json')).toBe(true);
    await rm(dir, { recursive: true });
  });

  it('accepts a clean inline svg and rejects unsafe markup', async () => {
    const dir = await copyFixture();
    const clean =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 24"><rect width="48" height="24" fill="#0f766e"/><text x="4" y="16" font-family="sans-serif" font-size="8" fill="#ffffff">A</text></svg>';
    await editJson(path.join(dir, 'editions/CS-2025/solutions.json'), (s) => {
      s['1'].solution = [
        { type: 'svg', value: clean, altText: 'A teal rectangle labelled A', width: 96, height: 48 },
        {
          type: 'svg',
          value: '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>',
          altText: 'Script',
        },
        {
          type: 'svg',
          value: '<svg viewBox="0 0 10 10"><rect onclick="x()"/></svg>',
          altText: 'Handler',
        },
        {
          type: 'svg',
          value: '<svg viewBox="0 0 10 10"><image href="https://evil.test/x.png"/></svg>',
          altText: 'Link',
        },
        {
          type: 'svg',
          value: '<svg viewBox="0 0 10 10"><rect fill="url(#g)"/></svg>',
          altText: 'Url',
        },
        {
          type: 'svg',
          value: '<svg viewBox="0 0 10 10"><!DOCTYPE svg></svg>',
          altText: 'Doctype',
        },
      ];
    });

    const content = await loadContent(dir);
    const loaded = content.editions[0]?.solutions.find((s) => s.n === 1)?.solution;
    expect(loaded?.[0]).toEqual({
      type: 'svg',
      value: clean,
      altText: 'A teal rectangle labelled A',
      width: 96,
      height: 48,
    });
    const text = content.issues
      .filter((i) => i.level === 'error')
      .map((i) => i.message)
      .join('\n');
    expect(text).toContain('svg block must not contain <script>');
    expect(text).toContain('svg block must not use event-handler attributes');
    expect(text).toContain('svg block must not link outside itself');
    expect(text).toContain('svg block must not contain javascript:, url(...) or @import');
    expect(text).toContain('svg block must not contain a DOCTYPE, ENTITY or XML declaration');
    await rm(dir, { recursive: true });
  });

  it('reports every kind of mistake with where it is', async () => {
    const dir = await copyFixture();
    await editJson(path.join(dir, 'editions/CS-2025/questions.json'), (qs) => {
      qs[0].answer = 'E'; // not an option
      qs[1].topics = ['no-such-topic'];
      qs[2].options = { A: 'x', B: 'y' }; // NAT with options
      qs[3].marks = 3; // no rule
      qs[0].content = 'Some text with ```c int x; ```'; // markdown code fence
      qs[1].content = 'Some text with <u>primary key</u>'; // raw HTML
      qs.push({ ...qs[0], answer: 'A' }); // number 1 again
    });

    const text = (await loadContent(dir)).issues
      .filter((i) => i.level === 'error')
      .map((i) => `${i.where}: ${i.message}`)
      .join('\n');
    expect(text).toContain('Q1: answer E is not one of the options');
    expect(text).toContain('Q2: topic "no-such-topic" is not in any CS syllabus file');
    expect(text).toContain('Q3: a NAT question has no options');
    expect(text).toContain('Q4: the marking scheme has no rule for NAT of 3 marks');
    expect(text).toContain('Q1: text block contains markdown code fences (```)');
    expect(text).toContain('Q2: text block contains raw HTML tags (e.g. <u>, <br>)');
    expect(text).toContain('Q1: question number used twice');
    await rm(dir, { recursive: true });
  });

  it('warns when the counts do not add up', async () => {
    const dir = await copyFixture();
    await editJson(path.join(dir, 'editions/CS-2025/edition.json'), (e) => {
      e.totalQuestions = 65;
    });
    const issues = (await loadContent(dir)).issues;
    expect(
      issues.some((i) => i.level === 'warning' && i.message.includes('totalQuestions is 65')),
    ).toBe(true);
    await rm(dir, { recursive: true });
  });

  it('rejects text that lost its encoding', async () => {
    const dir = await copyFixture();
    await editJson(path.join(dir, 'editions/CS-2025/questions.json'), (qs) => {
      qs[0].content = `women${String.fromCharCode(0xfffd)}s badminton`;
    });
    const errors = (await loadContent(dir)).issues.filter((i) => i.level === 'error');
    expect(
      errors.some(
        (e) => e.message.includes('broken character') && e.where.includes('questions.json line'),
      ),
    ).toBe(true);
    await rm(dir, { recursive: true });
  });

  it('rejects a bad JSON file', async () => {
    const dir = await copyFixture();
    await writeFile(path.join(dir, 'syllabus/CS/broken.json'), '{ nope');
    const issues = (await loadContent(dir)).issues;
    expect(issues.some((i) => i.level === 'error' && i.message.startsWith('not valid JSON'))).toBe(
      true,
    );
    await rm(dir, { recursive: true });
  });
});

describe('importing', () => {
  it('writes drafts first, which the API does not show', async () => {
    const summary = await importContent(db, await loadContent(fixture));
    expect(summary).toMatchObject({
      papers: 1,
      syllabusVersions: 1,
      editions: 1,
      questions: 4,
      published: 0,
    });
    const list = await request(createApp({ db })).get('/api/v1/questions?paper=CS');
    expect(list.body.meta.total).toBe(0);
  });

  it('publishes an edition and the app can read it', async () => {
    expect(await setEditionStatus(db, 'ed_cs_2025', 'published')).toBe(4);
    const app = createApp({ db });

    const list = await request(app).get('/api/v1/questions?paper=CS&limit=10');
    expect(list.body.meta.total).toBe(4);
    const [q1, q2, , q4] = list.body.data;
    expect(q1.id).toBe('q_cs_2025_01');
    expect(q1.negativeMarks).toBeCloseTo(1 / 3, 6); // from the standard scheme
    expect(q1.source).toEqual({ documentId: 'doc_cs_2025_qp', page: 2 });
    expect(q2.negativeMarks).toBe(0);
    expect(q2.topics.map((t: { id: string }) => t.id)).toEqual(['recurrences', 'complexity']);
    expect(q4.content[1]).toEqual({ type: 'image', assetId: 'fig_cs_2025_q4' });

    const answer = async (n: number) =>
      (await request(app).get(`/api/v1/questions/q_cs_2025_0${n}/answer`)).body.data;
    expect(await answer(1)).toMatchObject({ type: 'MCQ', correctOptions: ['B'] });
    expect((await answer(2)).correctOptions).toEqual(['A', 'C']);
    expect((await answer(3)).numeric).toEqual({ exact: 2 });
    expect((await answer(4)).numeric).toEqual({ min: 11.9, max: 12.1 });
  });

  it('serves hints and the solution apart from the question', async () => {
    const app = createApp({ db });
    const hints = await request(app).get('/api/v1/questions/q_cs_2025_01/hints');
    expect(hints.body.data).toEqual([
      {
        questionId: 'q_cs_2025_01',
        position: 1,
        content: [{ type: 'text', text: 'What does it mean for a sort to be stable?' }],
      },
      {
        questionId: 'q_cs_2025_01',
        position: 2,
        content: [{ type: 'math', value: 'O(n \\log n)', display: false }],
      },
    ]);

    const solution = await request(app).get('/api/v1/questions/q_cs_2025_01/solution');
    expect(solution.body.data).toMatchObject({ questionId: 'q_cs_2025_01', version: 1 });
    expect(solution.body.data.content).toEqual([
      { type: 'text', text: 'Merge sort keeps equal keys in their original order.' },
      { type: 'text', text: 'Therefore the answer is B.' },
    ]);

    // A question may have hints without a solution.
    const hinted = await request(app).get('/api/v1/questions/q_cs_2025_03/hints');
    expect(hinted.body.data).toHaveLength(1);
    expect((await request(app).get('/api/v1/questions/q_cs_2025_03/solution')).status).toBe(404);

    // Neither is ever part of a question read (FR-API-02).
    const question = await request(app).get('/api/v1/questions/q_cs_2025_01');
    const keys = Object.keys(question.body.data);
    expect(keys).not.toContain('hints');
    expect(keys).not.toContain('solution');

    // A question without hints answers with an empty list; unknown ones are 404.
    expect((await request(app).get('/api/v1/questions/q_cs_2025_02/hints')).body.data).toEqual([]);
    expect(
      (await request(app).get('/api/v1/questions/q_cs_2025_02/solution')).body.error.code,
    ).toBe('NOT_FOUND');
    expect((await request(app).get('/api/v1/questions/nope/hints')).status).toBe(404);
    expect((await request(app).get('/api/v1/questions/nope/solution')).status).toBe(404);
  });

  it('counts in the syllabus include sub-topics', async () => {
    const s = (await request(createApp({ db })).get('/api/v1/papers/CS/syllabus')).body.data;
    expect(s.version.document.officialUrl).toBe('https://example.org/cs-syllabus.pdf');
    const algorithms = s.sections[0].subjects.find((x: { id: string }) => x.id === 'algorithms');
    expect(algorithms.questionCount).toBe(3); // Q1, Q2, Q4
    const complexity = algorithms.topics.find((t: { id: string }) => t.id === 'complexity');
    expect(complexity.questionCount).toBe(2); // Q2 and Q4
  });

  it('is safe to run again and keeps published questions published', async () => {
    const before = await contentCounts(db);
    await importContent(db, await loadContent(fixture));
    expect(await contentCounts(db)).toEqual(before);
  });

  it('skips what did not change since the last import', async () => {
    const content = await loadContent(fixture);
    await importContent(db, content);
    const again = await importContent(db, content);
    expect(again).toMatchObject({ editions: 0, questions: 0, syllabusVersions: 0 });
    expect(again.skipped).toBe(4); // the edition, its solutions, the syllabus and the asset list

    const version = async () =>
      (
        await db.query<{ version: number }>('select version from questions where id = $1', [
          'q_cs_2025_01',
        ])
      ).rows[0]!.version;
    const before = await version();
    await importContent(db, content);
    expect(await version()).toBe(before);

    const forced = await importContent(db, content, { force: true });
    expect(forced).toMatchObject({ editions: 1, questions: 4, skipped: 0 });
    expect(await version()).toBe(before + 1);
  });

  it('imports an edition again after its file changes, and lists it as pending', async () => {
    const dir = await copyFixture();
    await importContent(db, await loadContent(dir));
    expect((await pendingChanges(db, await loadContent(dir))).changed).toEqual([]);

    await editJson(path.join(dir, 'editions/CS-2025/questions.json'), (qs) => {
      qs[0].content = 'Which sort is stable? (edited)';
    });
    const content = await loadContent(dir);
    expect((await pendingChanges(db, content)).changed).toEqual(['edition ed_cs_2025']);
    expect(await importContent(db, content)).toMatchObject({ editions: 1, skipped: 3 });
    const q = await request(createApp({ db })).get('/api/v1/questions/q_cs_2025_01');
    expect(q.body.data.content[0].text).toBe('Which sort is stable? (edited)');

    // Put the original text back for the tests that follow.
    await importContent(db, await loadContent(fixture));
    await rm(dir, { recursive: true });
  });

  it('writes only the solutions when only they change', async () => {
    const dir = await copyFixture();
    await importContent(db, await loadContent(dir));

    const questionVersion = async () =>
      (
        await db.query<{ version: number }>('select version from questions where id = $1', [
          'q_cs_2025_01',
        ])
      ).rows[0]!.version;
    const before = await questionVersion();

    await editJson(path.join(dir, 'editions/CS-2025/solutions.json'), (s) => {
      s['1'].hints[0] = 'Stability keeps equal keys in their original order.';
    });
    const content = await loadContent(dir);
    expect((await pendingChanges(db, content)).changed).toEqual(['solutions ed_cs_2025']);
    expect(await importContent(db, content)).toMatchObject({
      editions: 0,
      questions: 0,
      solutions: 2,
    });
    expect(await questionVersion()).toBe(before);

    const hints = await request(createApp({ db })).get('/api/v1/questions/q_cs_2025_01/hints');
    expect(hints.body.data[0].content).toEqual([
      { type: 'text', text: 'Stability keeps equal keys in their original order.' },
    ]);

    // An entry removed from the file is removed from the database too.
    await editJson(path.join(dir, 'editions/CS-2025/solutions.json'), (s) => {
      delete s['1'];
    });
    await importContent(db, await loadContent(dir));
    expect(
      (await request(createApp({ db })).get('/api/v1/questions/q_cs_2025_01/hints')).body.data,
    ).toEqual([]);
    expect(
      (await request(createApp({ db })).get('/api/v1/questions/q_cs_2025_01/solution')).status,
    ).toBe(404);

    // Put the original files back for the tests that follow.
    await importContent(db, await loadContent(fixture));
    await rm(dir, { recursive: true });
  });

  it('can be limited to some editions and rejects an unknown one', async () => {
    const content = await loadContent(fixture);
    const s = await importContent(db, content, { editions: ['CS-2025'], force: true });
    expect(s.editions).toBe(1);
    await expect(importContent(db, content, { editions: ['CS-1999'] })).rejects.toThrow(
      /No such edition/,
    );
  });

  it('prunes questions that left the file, only when asked', async () => {
    const dir = await copyFixture();
    await editJson(path.join(dir, 'editions/CS-2025/questions.json'), (qs) => qs.splice(3, 1));

    await importContent(db, await loadContent(dir));
    expect((await contentCounts(db)).questions).toBe(4);
    const s = await importContent(db, await loadContent(dir), { prune: true });
    expect(s.pruned).toBe(1);
    expect((await contentCounts(db)).questions).toBe(3);
    await rm(dir, { recursive: true });
  });

  it('refuses to move a topic to another subject', async () => {
    const dir = await copyFixture();
    await editJson(path.join(dir, 'syllabus/CS/2027.json'), (s) => {
      s.sections[0].subjects[1].topics.push({ id: 'sorting', name: 'Sorting again' });
    });
    await expect(importContent(db, await loadContent(dir))).rejects.toThrow(
      /already belongs to subject "algorithms"/,
    );
    await rm(dir, { recursive: true });
  });

  it('rolls everything back when a part fails', async () => {
    const before = await contentCounts(db);
    const dir = await copyFixture();
    await editJson(path.join(dir, 'editions/CS-2025/questions.json'), (qs) => {
      qs[0].content = 'Changed text';
    });
    await editJson(path.join(dir, 'syllabus/CS/2027.json'), (s) => {
      s.sections[0].subjects[1].topics.push({ id: 'sorting', name: 'x' });
    });
    await expect(importContent(db, await loadContent(dir))).rejects.toThrow();
    expect(await contentCounts(db)).toEqual(before);
    const q = await request(createApp({ db })).get('/api/v1/questions/q_cs_2025_01');
    expect(q.body.data.content[0].text).toBe('Which sort is stable?');
    await rm(dir, { recursive: true });
  });
});

describe('a paper held in two sets', () => {
  it('keeps the sets apart and lists one set after the other', async () => {
    await resetContent(db);
    const dir = await copyFixture();
    await rm(path.join(dir, 'editions/CS-2025'), { recursive: true });
    const base = path.join(fixture, 'editions/CS-2025');
    for (const [folder, name] of [
      ['CS-2026-set-2', 'Set 2'],
      ['CS-2026-set-1', 'Set 1'],
    ] as const) {
      await cp(base, path.join(dir, 'editions', folder), { recursive: true });
      // These sets hold questions 1 and 2 only, so the sample solutions do not apply.
      await rm(path.join(dir, 'editions', folder, 'solutions.json'));
      await editJson(path.join(dir, 'editions', folder, 'edition.json'), (e) => {
        e.year = 2026;
        e.session = name;
      });
      // Only questions 1 and 2, in each set.
      await editJson(path.join(dir, 'editions', folder, 'questions.json'), (qs) => qs.splice(2));
      await editJson(path.join(dir, 'editions', folder, 'edition.json'), (e) => {
        e.totalQuestions = 2;
        e.totalMarks = 3;
      });
    }
    const content = await loadContent(dir);
    expect(content.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(content.editions.map((e) => e.id).sort()).toEqual([
      'ed_cs_2026_set_1',
      'ed_cs_2026_set_2',
    ]);

    await importContent(db, content, { publish: true });
    const app = createApp({ db });
    const editions = await request(app).get('/api/v1/papers/CS');
    expect(editions.body.data.map((e: { session: string }) => e.session)).toEqual([
      'Set 1',
      'Set 2',
    ]);
    const list = await request(app).get('/api/v1/questions?paper=CS&year=2026&limit=10');
    expect(list.body.data.map((q: { id: string }) => q.id)).toEqual([
      'q_cs_2026_set_1_01',
      'q_cs_2026_set_1_02',
      'q_cs_2026_set_2_01',
      'q_cs_2026_set_2_02',
    ]);
    expect(list.body.data[2].edition.session).toBe('Set 2');
    await rm(dir, { recursive: true });
  });
});

describe('reset', () => {
  it('deletes all content and leaves the tables', async () => {
    await resetContent(db);
    expect(await contentCounts(db)).toMatchObject({
      papers: 0,
      questions: 0,
      answers: 0,
      topics: 0,
    });
    await importContent(db, await loadContent(fixture));
    expect((await contentCounts(db)).questions).toBe(4);
  });
});
