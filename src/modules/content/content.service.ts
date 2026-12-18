import { createHash } from 'node:crypto';
import { weightage } from './weightage';
import { AppError } from '@/common/errors/app-error';
import { makeCached } from '@/modules/search/cache';
import {
  ContentRepository,
  type AnswerRow,
  type AssetRow,
  type DocumentRow,
  type EditionRow,
  type EditionTypeRow,
  type QuestionFilter,
  type QuestionRow,
  type SyllabusTree,
  type TreeTopic,
  type VersionRow,
} from '@/modules/content/content.repository';

const documentJson = (d: DocumentRow) => ({
  id: d.id,
  kind: d.kind,
  title: d.title,
  officialUrl: d.officialUrl,
  ...(d.sourcePageUrl ? { sourcePageUrl: d.sourcePageUrl } : {}),
});

type TypeTotals = Record<string, { questions: number; marks: number }>;

function completeTypeTotals(
  e: Pick<EditionRow, 'totalQuestions' | 'totalMarks'>,
  rows: { type: string; questions: number; marks: number }[],
): TypeTotals | undefined {
  if (!rows.length) return undefined;
  let totalQ = 0;
  let totalM = 0;
  const totals: TypeTotals = Object.create(null);
  for (const r of rows) {
    totalQ += r.questions;
    totalM += r.marks;
    totals[r.type] = { questions: r.questions, marks: r.marks };
  }
  if (totalQ !== e.totalQuestions || Math.abs(totalM - e.totalMarks) > 1e-6) return undefined;
  return totals;
}

function groupTypeTotals(
  editions: EditionRow[],
  rows: EditionTypeRow[],
): Map<string, TypeTotals> {
  const byEdition = new Map<string, EditionTypeRow[]>();
  for (const r of rows) {
    const list = byEdition.get(r.editionId) ?? [];
    list.push(r);
    byEdition.set(r.editionId, list);
  }
  const out = new Map<string, TypeTotals>();
  for (const e of editions) {
    const totals = completeTypeTotals(e, byEdition.get(e.id) ?? []);
    if (totals) out.set(e.id, totals);
  }
  return out;
}

const editionJson = (e: EditionRow, typeTotals?: TypeTotals) => ({
  id: e.id,
  paperCode: e.paperCode,
  year: e.year,
  session: e.session,
  organisingInstitute: e.organisingInstitute,
  durationMinutes: e.durationMinutes,
  totalQuestions: e.totalQuestions,
  totalMarks: e.totalMarks,
  markingScheme: e.markingScheme,
  ...(typeTotals ? { typeTotals } : {}),
});

const versionJson = (v: VersionRow, doc?: DocumentRow) => ({
  id: v.id,
  label: v.label,
  fromYear: v.fromYear,
  toYear: v.toYear,
  // A version without a PDF has no `document` (Appendix B rule 8).
  ...(doc ? { document: { id: doc.id, officialUrl: doc.officialUrl } } : {}),
});

const answerJson = (a: AnswerRow) => ({
  questionId: a.questionId,
  type: a.type,
  answerKeyVersion: a.answerKeyVersion,
  ...(a.correctOptions ? { correctOptions: a.correctOptions } : {}),
  ...(a.numericExact !== null || a.numericMin !== null || a.numericMax !== null
    ? {
        numeric:
          a.numericExact !== null
            ? { exact: a.numericExact }
            : { min: a.numericMin, max: a.numericMax },
      }
    : {}),
  // Only a numerical answer has a unit and a precision.
  ...(a.type === 'NAT' ? { unit: a.unit, precision: a.precision } : {}),
});

/** Every `assetId` mentioned anywhere inside question content or options. */
export function assetIdsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) assetIdsIn(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'assetId' && typeof v === 'string' && v) found.add(v);
      else assetIdsIn(v, found);
    }
  }
  return found;
}

export class ContentService {
  // Content changes only when someone imports it, so every read is memoized for a few minutes.
  private readonly cached: ReturnType<typeof makeCached>;
  // The fingerprint is what apps poll, so it is kept for a short time only.
  private readonly versionCached: ReturnType<typeof makeCached>;

  constructor(
    private readonly repo: ContentRepository,
    cacheTtlMs = 0,
  ) {
    this.cached = makeCached(cacheTtlMs, 1000);
    this.versionCached = makeCached(Math.min(cacheTtlMs, 30_000), 1);
  }

  /** Changes whenever content is imported, added or removed. Apps use it to check their stored copy. */
  contentVersion() {
    return this.versionCached('content-version', async () =>
      createHash('sha1')
        .update(await this.repo.contentStamp())
        .digest('hex')
        .slice(0, 12),
    );
  }

  /**
   * What the app needs to draw its first screens, in one answer: the papers and, for each wanted
   * paper, its editions, syllabus versions and latest syllabus. Replaces 3 to 5 separate requests.
   */
  async bootstrap(codes?: string[], includeYears = false) {
    const papers = await this.papers();
    const wanted = codes?.length ? [...new Set(codes)] : papers.map((p) => p.code);
    for (const code of wanted) {
      if (!papers.some((p) => p.code === code)) throw AppError.notFound('Paper not found');
    }
    const [contentVersion, perPaper] = await Promise.all([
      this.contentVersion(),
      Promise.all(
        wanted.map(async (code) => {
          const [editions, syllabusVersions, syllabus] = await Promise.all([
            this.editions(code),
            this.syllabusVersions(code),
            this.syllabus(code, undefined, includeYears),
          ]);
          return [code, { editions, syllabusVersions, syllabus }] as const;
        }),
      ),
    ]);
    return { contentVersion, papers, byPaper: Object.fromEntries(perPaper) };
  }

  /**
   * An edition, its documents and all its questions with their images, in one answer. Never
   * carries answers: an exam must not see them before it is submitted.
   */
  editionBundle(id: string) {
    return this.cached(`bundle:${id}`, async () => {
      const [edition, documents, rows] = await Promise.all([
        this.repo.edition(id),
        this.repo.editionDocuments(id),
        this.repo.editionQuestions(id),
      ]);
      if (!edition) throw AppError.notFound('Edition not found');
      const questions = rows.map((r) => questionJson(r));
      return {
        edition: editionJson(edition),
        documents: documents.map(documentJson),
        questions,
        assets: await this.assetsOf(questions),
      };
    });
  }

  /** The images used by `items` (questions), keyed by asset id. Unknown ids are left out. */
  async assetsOf(items: unknown): Promise<Record<string, AssetRow>> {
    const ids = [...assetIdsIn(items)].sort();
    if (ids.length === 0) return {};
    const rows = await this.cached(`assets-of:${ids.join(',')}`, () => this.repo.assetsByIds(ids));
    return Object.fromEntries(rows.map((a) => [a.id, a]));
  }

  /** Published questions in the order of `ids`; ids the server does not have are left out. */
  async questionsByIds(ids: string[], includeDifficulty = false) {
    const rows = new Map((await this.repo.questionsByIds(ids)).map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = rows.get(id);
      return row ? [questionJson(row, includeDifficulty)] : [];
    });
  }

  /** Answers in the order of `ids`; ids without an answer are left out. */
  async answersByIds(ids: string[]) {
    const rows = new Map((await this.repo.answersByIds(ids)).map((r) => [r.questionId, r]));
    return ids.flatMap((id) => {
      const row = rows.get(id);
      return row ? [answerJson(row)] : [];
    });
  }

  /**
   * Fills the caches before the first student asks, so nobody waits for the syllabus counts.
   * Safe to repeat; a failure is returned to the caller to log, never thrown into a request.
   */
  async warm() {
    const papers = await this.papers();
    await Promise.all(
      papers.map((p) =>
        Promise.all([this.editions(p.code), this.syllabusVersions(p.code), this.syllabus(p.code)]),
      ),
    );
    await this.contentVersion();
  }

  papers() {
    return this.cached('papers', () => this.repo.papers());
  }

  editions(paperCode: string, includeBreakdown = false) {
    const key = includeBreakdown ? `editions:breakdown:${paperCode}` : `editions:${paperCode}`;
    return this.cached(key, async () => {
      const [rows, typeRows] = await Promise.all([
        this.repo.editions(paperCode),
        includeBreakdown ? this.repo.editionTypeTotals({ paperCode }) : Promise.resolve([]),
      ]);
      // The common case is one query; only an empty answer needs to tell "no editions" from "no paper".
      if (rows.length === 0 && !(await this.repo.paperExists(paperCode))) {
        throw AppError.notFound('Paper not found');
      }
      if (!includeBreakdown) return rows.map((e) => editionJson(e));
      const byEdition = groupTypeTotals(rows, typeRows);
      return rows.map((e) => editionJson(e, byEdition.get(e.id)));
    });
  }

  weightage(code: string) {
    return this.cached(`weightage:${code}`, async () => {
      const editions = await this.editions(code);
      return weightage(code, editions, await this.repo.weightageRows(code));
    });
  }

  edition(id: string, includeBreakdown = false) {
    const key = includeBreakdown ? `edition:breakdown:${id}` : `edition:${id}`;
    return this.cached(key, async () => {
      const [edition, typeRows] = await Promise.all([
        this.repo.edition(id),
        includeBreakdown ? this.repo.editionTypeTotals({ editionId: id }) : Promise.resolve([]),
      ]);
      if (!edition) throw AppError.notFound('Edition not found');
      return editionJson(
        edition,
        includeBreakdown ? completeTypeTotals(edition, typeRows) : undefined,
      );
    });
  }

  syllabusVersions(paperCode: string) {
    return this.cached(`syllabus-versions:${paperCode}`, async () => {
      const [versions, docs] = await Promise.all([
        this.repo.versions(paperCode),
        this.repo.syllabusDocumentsOfPaper(paperCode),
      ]);
      if (versions.length === 0 && !(await this.repo.paperExists(paperCode))) {
        throw AppError.notFound('Paper not found');
      }
      return versions.map((v) =>
        versionJson(
          v,
          docs.find((d) => d.syllabusVersionId === v.id),
        ),
      );
    });
  }

  /** The latest version when `versionId` is missing. Counts are computed here, never stored. */
  syllabus(paperCode: string, versionId?: string, includeYears = false) {
    return this.cached(
      `syllabus:${paperCode}:${versionId ?? ''}:${includeYears ? 'years' : ''}`,
      () => this.buildSyllabus(paperCode, versionId, includeYears),
    );
  }

  private async buildSyllabus(paperCode: string, versionId?: string, includeYears = false) {
    const [paper, versions, shared, docs, yearRows] = await Promise.all([
      this.repo.paper(paperCode),
      this.repo.versions(paperCode),
      this.repo.sharedSubjectIds(),
      this.repo.syllabusDocumentsOfPaper(paperCode),
      includeYears ? this.repo.topicYearRanges(paperCode) : Promise.resolve([]),
    ]);
    if (!paper) throw AppError.notFound('Paper not found');
    const version = versionId ? versions.find((v) => v.id === versionId) : versions[0];
    if (!version) throw AppError.notFound('Syllabus version not found');

    const hits = await this.repo.topicHits(paperCode, version.fromYear, version.toYear);
    const byTopic = new Map<string, Set<string>>();
    for (const h of hits) {
      const set = byTopic.get(h.topicId) ?? new Set<string>();
      set.add(h.questionId);
      byTopic.set(h.topicId, set);
    }
    const yearsByTopic = new Map<string, { minYear: number; maxYear: number }>();
    for (const r of yearRows) {
      yearsByTopic.set(r.topicId, { minYear: r.minYear, maxYear: r.maxYear });
    }
    const countFor = (topics: TreeTopic[]) => {
      const ids = new Set<string>();
      const walk = (list: TreeTopic[]) => {
        for (const t of list) {
          for (const q of byTopic.get(t.id) ?? []) ids.add(q);
          walk(t.subtopics ?? []);
        }
      };
      walk(topics);
      return ids.size;
    };
    const yearRangeFor = (topics: TreeTopic[]) => {
      let min: number | null = null;
      let max: number | null = null;
      const walk = (list: TreeTopic[]) => {
        for (const t of list) {
          const range = yearsByTopic.get(t.id);
          if (range) {
            min = min === null ? range.minYear : Math.min(min, range.minYear);
            max = max === null ? range.maxYear : Math.max(max, range.maxYear);
          }
          walk(t.subtopics ?? []);
        }
      };
      walk(topics);
      return { yearFrom: min, yearTo: max };
    };
    const topicJson = (t: TreeTopic): object => ({
      id: t.id,
      name: t.name,
      questionCount: countFor([t]),
      subtopics: (t.subtopics ?? []).map(topicJson),
    });
    const tree: SyllabusTree = version.tree;
    return {
      paper: { code: paper.code, name: paper.name },
      version: versionJson(
        version,
        docs.find((d) => d.syllabusVersionId === version.id),
      ),
      sections: tree.sections.map((section) => ({
        name: section.name,
        officialCode: section.officialCode ?? null,
        subjects: section.subjects.map((s) => ({
          id: s.id,
          name: s.name,
          shared: shared.has(s.id),
          questionCount: countFor(s.topics),
          ...(includeYears ? yearRangeFor(s.topics) : {}),
          topics: s.topics.map(topicJson),
        })),
      })),
    };
  }

  questions(
    filter: QuestionFilter,
    page: number,
    limit: number,
    options: { includeDifficulty?: boolean } = {},
  ) {
    const includeDifficulty = options.includeDifficulty ?? false;
    return this.cached(
      `questions:${JSON.stringify([filter, page, limit, includeDifficulty])}`,
      async () => {
        const { rows, total } = await this.repo.questions(filter, (page - 1) * limit, limit);
        return {
          items: rows.map((r) => questionJson(r, includeDifficulty)),
          meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        };
      },
    );
  }

  /** All published question candidates matching `filter` for custom-test generation (FR-CST-BE-03). */
  customTestCandidates(filter: QuestionFilter) {
    return this.cached(`custom-test-candidates:${JSON.stringify(filter)}`, () =>
      this.repo.customTestCandidates(filter),
    );
  }

  question(id: string, includeDifficulty = false) {
    return this.cached(`question:${id}:${includeDifficulty ? 'diff' : ''}`, async () => {
      const row = await this.repo.question(id);
      if (!row) throw AppError.notFound('Question not found');
      return questionJson(row, includeDifficulty);
    });
  }

  answer(questionId: string) {
    return this.cached(`answer:${questionId}`, async () => {
      const row = await this.repo.answer(questionId);
      if (!row) throw AppError.notFound('Answer not found');
      return answerJson(row);
    });
  }

  answerKey(editionId: string) {
    return this.cached(`answer-key:${editionId}`, async () => {
      const rows = await this.repo.answerKey(editionId);
      if (rows.length === 0 && !(await this.repo.edition(editionId))) {
        throw AppError.notFound('Edition not found');
      }
      return rows.map(answerJson);
    });
  }

  /** Hints of a question, easiest first. A question without hints answers with an empty list. */
  hints(questionId: string) {
    return this.cached(`hints:${questionId}`, async () => {
      const row = await this.repo.solution(questionId);
      if (!row) {
        if (!(await this.repo.publishedQuestionExists(questionId))) {
          throw AppError.notFound('Question not found');
        }
        return [];
      }
      return row.hints.map((content, i) => ({ questionId, position: i + 1, content }));
    });
  }

  /** The worked solution of one question. Never part of a question read (FR-API-02). */
  solution(questionId: string) {
    return this.cached(`solution:${questionId}`, async () => {
      const row = await this.repo.solution(questionId);
      if (!row?.body || row.body.length === 0) throw AppError.notFound('Solution not found');
      return { questionId, content: row.body, version: row.version };
    });
  }

  editionDocuments(editionId: string) {
    return this.cached(`edition-documents:${editionId}`, async () => {
      const rows = await this.repo.editionDocuments(editionId);
      if (rows.length === 0 && !(await this.repo.edition(editionId))) {
        throw AppError.notFound('Edition not found');
      }
      return rows.map(documentJson);
    });
  }

  syllabusDocuments(versionId: string) {
    return this.cached(`syllabus-documents:${versionId}`, async () => {
      const rows = await this.repo.syllabusDocuments([versionId]);
      if (rows.length === 0 && !(await this.repo.version(versionId))) {
        throw AppError.notFound('Syllabus version not found');
      }
      return rows.map(documentJson);
    });
  }

  /** Where an official document lives. The API never serves the file itself. */
  documentUrl(id: string) {
    return this.cached(`document-url:${id}`, async () => {
      const doc = await this.repo.document(id);
      if (!doc) throw AppError.notFound('Document not found');
      return doc.officialUrl;
    });
  }

  asset(id: string) {
    return this.cached(`asset:${id}`, async () => {
      const asset = await this.repo.asset(id);
      if (!asset) throw AppError.notFound('Asset not found');
      return asset;
    });
  }
}

/** A question as the app reads it. Never carries an answer (FR-API-02). */
export function questionJson(q: QuestionRow, includeDifficulty = false) {
  return {
    id: q.id,
    paper: { code: q.paperCode, name: q.paperName },
    edition: { id: q.editionId, year: q.year, session: q.session },
    originalNumber: q.originalNumber,
    type: q.type,
    marks: q.marks,
    ...(includeDifficulty && q.difficulty ? { difficulty: q.difficulty } : {}),
    negativeMarks: q.negativeMarks,
    content: q.content,
    options: q.options,
    topics: q.topics,
    ...(q.sourceDocumentId
      ? { source: { documentId: q.sourceDocumentId, page: q.sourcePage } }
      : {}),
    version: q.version,
  };
}
