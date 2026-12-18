import { randomUUID } from 'node:crypto';
import type { QuestionFilter, QuestionRow } from '@/modules/content/content.repository';
import { wantsDifficulty } from '@/modules/content/content.schema';
import { ContentService, questionJson } from '@/modules/content/content.service';
import type { CustomTestPreviewInput } from '@/modules/custom-tests/custom-tests.schema';

function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const DIFFICULTY_RANK: Record<string, number> = {
  easy: 0,
  medium: 1,
  hard: 2,
};

function orderQuestions(
  rows: QuestionRow[],
  order: CustomTestPreviewInput['order'],
  rand: () => number,
): QuestionRow[] {
  if (order === 'sequential') {
    return [...rows].sort(
      (a, b) =>
        b.year - a.year ||
        a.paperCode.localeCompare(b.paperCode) ||
        a.originalNumber - b.originalNumber ||
        a.id.localeCompare(b.id),
    );
  }
  if (order === 'random') {
    return seededShuffle(rows, rand);
  }
  // Adaptive: group easy -> medium -> hard -> unset, shuffled deterministically within each tier.
  const buckets: QuestionRow[][] = [[], [], [], []];
  for (const r of rows) {
    const idx = r.difficulty ? (DIFFICULTY_RANK[r.difficulty] ?? 3) : 3;
    buckets[idx]!.push(r);
  }
  return buckets.flatMap((b) => seededShuffle(b, rand));
}

function bucketKey(row: QuestionRow, balance: CustomTestPreviewInput['balance']): string {
  if (balance === 'equal_per_paper') return row.paperCode;
  if (balance === 'equal_per_subject') {
    const first = row.topics[0];
    return first?.subject ?? 'General';
  }
  return 'all';
}

function balanceQuestions(
  rows: QuestionRow[],
  order: CustomTestPreviewInput['order'],
  balance: CustomTestPreviewInput['balance'],
  rand: () => number,
): QuestionRow[] {
  if (balance === 'as_it_comes') return orderQuestions(rows, order, rand);

  const grouped = new Map<string, QuestionRow[]>();
  for (const row of rows) {
    const key = bucketKey(row, balance);
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  const queues = [...grouped.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((k) => orderQuestions(grouped.get(k)!, order, rand));

  const out: QuestionRow[] = [];
  let cursor = 0;
  let advanced = true;
  while (advanced) {
    advanced = false;
    for (const q of queues) {
      if (cursor < q.length) {
        out.push(q[cursor]!);
        advanced = true;
      }
    }
    cursor++;
  }
  return out;
}

export class CustomTestsService {
  constructor(private readonly content: ContentService) {}

  async preview(input: CustomTestPreviewInput) {
    const filter: QuestionFilter = {
      papers: input.papers,
      subjects: input.subjects,
      topics: input.topics,
      years: input.years,
      yearFrom: input.yearFrom,
      yearTo: input.yearTo,
      types: input.types,
      marksIn: input.marks,
      difficulty: input.difficulty,
      includeQuestionIds: input.includeQuestionIds,
      excludeQuestionIds: input.excludeQuestionIds,
    };

    const candidates = await this.content.customTestCandidates(filter);
    const totalMatching = candidates.length;
    const includeDifficulty = wantsDifficulty(input.expand);
    const rand = mulberry32(hashSeed(input.seed ?? randomUUID()));
    const ordered = balanceQuestions(candidates, input.order, input.balance, rand);

    const tests = [];
    for (let i = 0; i < input.tests; i++) {
      const slice = ordered.slice(i * input.count, (i + 1) * input.count);
      if (slice.length === 0) break;
      const sourceEditionIds: string[] = [];
      const seenEditions = new Set<string>();
      let totalMarks = 0;
      for (const q of slice) {
        totalMarks += q.marks;
        if (!seenEditions.has(q.editionId)) {
          seenEditions.add(q.editionId);
          sourceEditionIds.push(q.editionId);
        }
      }
      tests.push({
        index: i + 1,
        questionIds: slice.map((q) => q.id),
        sourceEditionIds,
        questionCount: slice.length,
        totalMarks,
        questions: slice.map((q) => questionJson(q, includeDifficulty)),
      });
    }

    return { totalMatching, tests };
  }
}
