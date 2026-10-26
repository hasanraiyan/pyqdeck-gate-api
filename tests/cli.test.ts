import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addAsset,
  addQuestions,
  editionStatus,
  findQuestions,
  initEdition,
  listAssetsDetailed,
  listEditions,
  listTopics,
  removeQuestions,
  resolveEdition,
  showQuestions,
} from '@/cli/ops';
import { parsePages, pdfImage, pdfInfo, pdfText } from '@/cli/pdf';
import { fillQuestionsFromKey, parseKeyWords } from '@/cli/key';
import { auditContent } from '@/cli/audit';
import { exportEditionMarkdown } from '@/cli/export';
import { syllabusTree } from '@/cli/syllabus';

const fixtures = path.join(__dirname, 'fixtures');

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'gate-'));
  await cp(path.join(fixtures, 'content', 'papers.json'), path.join(root, 'papers.json'));
  await cp(path.join(fixtures, 'content', 'syllabus'), path.join(root, 'syllabus'), {
    recursive: true,
  });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const mcq = (n: number, extra: object = {}) => ({
  n,
  type: 'MCQ',
  marks: 1,
  content: `Question ${n}`,
  options: { A: 'one', B: 'two' },
  topics: ['sorting'],
  answer: 'A',
  ...extra,
});

const questionsOf = async (folder: string) =>
  JSON.parse(await readFile(path.join(root, 'editions', folder, 'questions.json'), 'utf8')) as {
    n: number;
  }[];

describe('editions', () => {
  it('creates a folder with empty files and finds it by any spelling', async () => {
    const r = await initEdition(root, 'cs', 2024, 'set1');
    expect(r).toMatchObject({ folder: 'CS-2024-set1', id: 'ed_cs_2024_set1' });
    for (const ref of ['CS-2024-set1', 'cs-2024-set1', 'ed_cs_2024_set1']) {
      expect((await resolveEdition(root, ref)).folder).toBe('CS-2024-set1');
    }
    await expect(initEdition(root, 'CS', 2024, 'set1')).rejects.toThrow(/already exists/);
    await expect(resolveEdition(root, 'CS-1999')).rejects.toThrow(/Existing: CS-2024-set1/);
  });

  it('turns a session name like "Set 1" into a safe folder and id', async () => {
    const r = await initEdition(root, 'CS', 2026, 'Set 1');
    expect(r).toMatchObject({ folder: 'CS-2026-set-1', id: 'ed_cs_2026_set_1' });
    expect((await resolveEdition(root, 'ed_cs_2026_set_1')).folder).toBe('CS-2026-set-1');
  });

  it('lists the topic ids of a paper', async () => {
    const rows = await listTopics(root, 'cs');
    expect(rows.map((r) => r.id)).toEqual(['sorting', 'complexity', 'recurrences', 'c-pointers']);
    expect(rows.find((r) => r.id === 'recurrences')).toMatchObject({
      subject: 'algorithms',
      depth: 1,
    });
    expect(await listTopics(root, 'DA')).toEqual([]);
  });
});

describe('adding questions', () => {
  beforeEach(async () => {
    await initEdition(root, 'CS', 2025);
  });

  it('adds a list or a single object, in number order', async () => {
    await addQuestions(root, 'CS-2025', [mcq(3), mcq(1)]);
    const r = await addQuestions(root, 'CS-2025', mcq(2));
    expect(r).toMatchObject({ added: 1, replaced: 0, total: 3 });
    expect((await questionsOf('CS-2025')).map((q) => q.n)).toEqual([1, 2, 3]);
  });

  it('keeps the short form that was written', async () => {
    await addQuestions(root, 'CS-2025', mcq(1));
    const saved = (await questionsOf('CS-2025'))[0] as unknown as {
      content: unknown;
      answer: unknown;
    };
    expect(saved.content).toBe('Question 1');
    expect(saved.answer).toBe('A');
  });

  it('refuses a number that exists unless told to replace it', async () => {
    await addQuestions(root, 'CS-2025', mcq(1));
    await expect(addQuestions(root, 'CS-2025', mcq(1, { content: 'New' }))).rejects.toThrow(
      /Already there: 1/,
    );
    const r = await addQuestions(root, 'CS-2025', mcq(1, { content: 'New' }), { replace: true });
    expect(r.replaced).toBe(1);
    expect(((await questionsOf('CS-2025'))[0] as unknown as { content: string }).content).toBe(
      'New',
    );
  });

  it('puts the file back when the edition would have errors', async () => {
    await addQuestions(root, 'CS-2025', mcq(1));
    await expect(
      addQuestions(root, 'CS-2025', mcq(2, { topics: ['not-a-topic'] })),
    ).rejects.toThrow(/Q2: topic "not-a-topic" is not in any CS syllabus file/);
    expect((await questionsOf('CS-2025')).map((q) => q.n)).toEqual([1]);
  });

  it('names the question and field of a malformed input', async () => {
    await expect(
      addQuestions(root, 'CS-2025', [mcq(1), { ...mcq(2), type: 'XYZ' }]),
    ).rejects.toThrow(/Question 2: type/);
    expect(await questionsOf('CS-2025')).toEqual([]);
  });

  it('removes questions', async () => {
    await addQuestions(root, 'CS-2025', [mcq(1), mcq(2), mcq(3)]);
    expect(await removeQuestions(root, 'CS-2025', [2])).toEqual({ removed: 1, total: 2 });
  });

  it('reports what is done and what is missing', async () => {
    await addQuestions(root, 'CS-2025', [mcq(1), mcq(3)]);
    const { editions } = await editionStatus(root);
    expect(editions[0]).toMatchObject({
      folder: 'CS-2025',
      questions: 2,
      expected: 65,
      byType: { MCQ: 2 },
      errors: 0,
    });
    expect(editions[0]!.missing).toHaveLength(63);
    expect(editions[0]!.missing).not.toContain(1);
  });

  it('shows a question as plain text', async () => {
    await addQuestions(root, 'CS-2025', [
      mcq(1, {
        content: ['Value of', { type: 'math', value: 'x^2' }, 'is'],
        answer: ['A'],
        type: 'MSQ',
        marks: 2,
        page: 4,
      }),
      {
        n: 2,
        type: 'NAT',
        marks: 1,
        content: 'Count',
        topics: ['sorting'],
        answer: { min: 1.9, max: 2.1 },
      },
    ]);
    const [one, two] = await showQuestions(root, 'CS-2025', [1, 2]);
    expect(one).toContain('q_cs_2025_01  MSQ  2 marks  (p.4)');
    expect(one).toContain('Value of $x^2$ is');
    expect(one).toContain('(A) one');
    expect(one).toContain('answer: A');
    expect(two).toContain('answer: 1.9 to 2.1');
    await expect(showQuestions(root, 'CS-2025', [9])).rejects.toThrow(/No question 9/);
  });
});

describe('assets', () => {
  it('copies the image and lists it, newest entry replacing an older one', async () => {
    const publicDir = path.join(root, 'public');
    const file = path.join(fixtures, 'sample.pdf'); // any file will do as a stand-in
    const first = await addAsset(root, publicDir, 'fig_a', file, { altText: 'A' });
    expect(first.url).toBe('/static/images/fig_a.pdf');
    await addAsset(root, publicDir, 'fig_a', file, { altText: 'B' });
    const list = JSON.parse(await readFile(path.join(root, 'assets.json'), 'utf8'));
    expect(list).toHaveLength(1);
    expect(list[0].altText).toBe('B');
    expect((await stat(path.join(publicDir, 'images', 'fig_a.pdf'))).size).toBeGreaterThan(0);
  });
});

describe('pdf', () => {
  const sample = path.join(fixtures, 'sample.pdf');

  it('reads page count, text and sizes', async () => {
    expect(await pdfInfo(sample)).toMatchObject({
      pages: 2,
      sizes: [{ page: 1, width: 300, height: 400 }, { page: 2 }],
    });
    const [p1] = await pdfText(sample, '1');
    expect(p1!.text).toContain('Q1. Which sort is stable?');
    expect((await pdfText(sample)).map((p) => p.page)).toEqual([1, 2]);
    await expect(pdfText(sample, '3')).rejects.toThrow(/outside 1-2/);
  });

  it('parses page lists', () => {
    expect(parsePages('1-3,7', 9)).toEqual([1, 2, 3, 7]);
    expect(() => parsePages('x', 9)).toThrow(/Bad page list/);
  });

  it('renders a page and a clipped part of it', async () => {
    const out = path.join(root, 'page.png');
    const whole = await pdfImage(sample, { page: 1, out, scale: 1 });
    expect(whole).toMatchObject({ width: 300, height: 400 });
    const part = await pdfImage(sample, {
      page: 1,
      out: path.join(root, 'part.png'),
      clip: [40, 150, 200, 260],
      scale: 2,
    });
    expect(part).toMatchObject({ width: 320, height: 220 });
    const png = await readFile(path.join(root, 'part.png'));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    await expect(pdfImage(sample, { page: 5, out })).rejects.toThrow(/outside 1-2/);
  });
});

describe('new tools and ops', () => {
  beforeEach(async () => {
    await initEdition(root, 'CS', 2025);
    await addQuestions(root, 'CS-2025', [
      mcq(1, { content: 'Sorting array with quicksort', topics: ['sorting'] }),
      mcq(2, { content: 'Recurrence relation solution', topics: ['recurrences'] }),
    ]);
  });

  it('searches questions across editions by query, topic, and paper', async () => {
    const res = await findQuestions(root, 'quicksort');
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ n: 1, paper: 'CS', year: 2025 });

    const topicRes = await findQuestions(root, undefined, { topic: 'recurrences' });
    expect(topicRes).toHaveLength(1);
    expect(topicRes[0]!.n).toBe(2);

    const empty = await findQuestions(root, 'nonexistent query');
    expect(empty).toHaveLength(0);
  });

  it('lists editions with completion stats', async () => {
    const list = await listEditions(root);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      folder: 'CS-2025',
      paper: 'CS',
      year: 2025,
      totalQuestions: 2,
      expectedQuestions: 65,
      isComplete: false,
    });
  });

  it('parses answer key words and fills draft questions', () => {
    // Simulated words: 1 1 MCQ CS A 1 2 1 NAT CS 10 to 12 2
    const words = [
      '1', '1', 'MCQ', 'CS', 'A', '1',
      '2', '1', 'NAT', 'CS', '10', 'to', '12', '2',
    ];
    const key = parseKeyWords(words);
    expect(key[1]).toMatchObject({ type: 'MCQ', key: 'A', marks: 1 });
    expect(key[2]).toMatchObject({ type: 'NAT', key: '10 to 12', marks: 2 });

    const drafts = [
      { n: 1, content: 'Q1', options: { A: 'A', B: 'B' }, topics: ['sorting'] },
      { n: 2, content: 'Q2', topics: ['sorting'] },
    ];
    const filled = fillQuestionsFromKey(key, drafts);
    expect(filled[0]).toMatchObject({ n: 1, type: 'MCQ', marks: 1, answer: 'A' });
    expect(filled[1]).toMatchObject({ n: 2, type: 'NAT', marks: 2, answer: { min: 10, max: 12 } });
  });

  it('exports edition to formatted Markdown', async () => {
    const exp = await exportEditionMarkdown(root, 'CS-2025', { answers: true });
    expect(exp.markdown).toContain('# GATE 2025');
    expect(exp.markdown).toContain('Sorting array with quicksort');
    expect(exp.markdown).toContain('Answer Key & Topic Breakdown');
  });

  it('renders syllabus tree and topic stats', async () => {
    const trees = await syllabusTree(root, 'CS');
    expect(trees).toHaveLength(1);
    expect(trees[0]!.tree).toContain('Algorithms');
    expect(trees[0]!.tree).toContain('sorting');
    expect(trees[0]!.stats.find((s) => s.id === 'sorting')?.questionCount).toBe(1);
  });

  it('audits content and reports orphan assets or missing fields', async () => {
    const audit = await auditContent(root, 'CS-2025');
    expect(audit.totalEditions).toBe(1);
    expect(audit.totalQuestions).toBe(2);
    // Missing page numbers in questions will be flagged as warning
    expect(audit.issues.some((i) => i.category === 'formatting')).toBe(true);
  });

  it('lists detailed assets and verifies disk presence', async () => {
    const publicDir = path.join(root, 'public');
    const file = path.join(fixtures, 'sample.pdf');
    await addAsset(root, publicDir, 'fig_test', file, { altText: 'Test' });

    const assets = await listAssetsDetailed(root, publicDir);
    expect(assets).toHaveLength(1);
    expect(assets[0]!).toMatchObject({
      id: 'fig_test',
      fileExists: true,
      isCloudUrl: false,
    });
  });
});
