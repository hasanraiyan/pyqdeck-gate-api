import { expect, it } from 'vitest';
import { weightage } from '@/modules/content/weightage';

it('counts distinct subjects once, averages sets, excludes incomplete years and preserves missing years', () => {
  const edition = (id: string, year: number) => ({ id, year, totalQuestions: 1, totalMarks: 2 });
  const row = (
    editionId: string,
    subjects: Record<string, string>,
    marks = 2,
    topics?: Record<string, { name: string; subjectId: string }>,
  ) => ({
    editionId,
    type: 'MCQ',
    marks,
    subjects,
    ...(topics ? { topics } : {}),
  });
  const result = weightage(
    'CS',
    [
      edition('a', 2026),
      edition('b', 2026),
      edition('missing', 2025),
      edition('partial', 2024),
      edition('c', 2023),
    ],
    [
      row('a', { os: 'OS', db: 'Databases' }),
      row('b', { os: 'OS' }, 2, { t1: { name: 'Scheduling', subjectId: 'os' } }),
      row('partial', { x: 'Draft' }, 1),
      row('c', {}),
    ],
  );
  expect(result.editions).toHaveLength(3);
  expect(result.editions[0]?.types).toEqual({ MCQ: { questions: 1, marks: 2 } });
  expect(result.editions[0]?.subjectMarks).toEqual({ os: 1, db: 1 });
  expect(result.editions[0]?.subjectBreakdown).toEqual({
    os: { q1: 0, q2: 1, otherQ: 0, marks: 1 },
    db: { q1: 0, q2: 1, otherQ: 0, marks: 1 },
  });
  expect(result.topics).toEqual({
    t1: { name: 'Scheduling', subjectId: 'os', q1: 0, q2: 1, otherQ: 0, marks: 2 },
  });
  expect(result.years).toEqual([
    { year: 2023, papers: 1, subjectMarks: { os: 0, db: 0, _other: 2 } },
    { year: 2026, papers: 2, subjectMarks: { os: 1.5, db: 0.5, _other: 0 } },
  ]);
});
