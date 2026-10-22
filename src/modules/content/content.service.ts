import { AppError } from '@/common/errors/app-error';
import { makeCached } from '@/modules/search/cache';
import {
  ContentRepository,
  type AnswerRow,
  type DocumentRow,
  type EditionRow,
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

const editionJson = (e: EditionRow) => ({
  id: e.id,
  paperCode: e.paperCode,
  year: e.year,
  session: e.session,
  organisingInstitute: e.organisingInstitute,
  durationMinutes: e.durationMinutes,
  totalQuestions: e.totalQuestions,
  totalMarks: e.totalMarks,
  markingScheme: e.markingScheme,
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

export class ContentService {
  // Content changes only when someone imports it, so every read is memoized for a few minutes.
  private readonly cached: ReturnType<typeof makeCached>;

  constructor(
    private readonly repo: ContentRepository,
    cacheTtlMs = 0,
  ) {
    this.cached = makeCached(cacheTtlMs, 1000);
  }

  papers() {
    return this.cached('papers', () => this.repo.papers());
  }

  editions(paperCode: string) {
    return this.cached(`editions:${paperCode}`, async () => {
      const rows = await this.repo.editions(paperCode);
      // The common case is one query; only an empty answer needs to tell "no editions" from "no paper".
      if (rows.length === 0 && !(await this.repo.paperExists(paperCode))) {
        throw AppError.notFound('Paper not found');
      }
      return rows.map(editionJson);
    });
  }

  edition(id: string) {
    return this.cached(`edition:${id}`, async () => {
      const edition = await this.repo.edition(id);
      if (!edition) throw AppError.notFound('Edition not found');
      return editionJson(edition);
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
  syllabus(paperCode: string, versionId?: string) {
    return this.cached(`syllabus:${paperCode}:${versionId ?? ''}`, () =>
      this.buildSyllabus(paperCode, versionId),
    );
  }

  private async buildSyllabus(paperCode: string, versionId?: string) {
    const [paper, versions, shared, docs] = await Promise.all([
      this.repo.paper(paperCode),
      this.repo.versions(paperCode),
      this.repo.sharedSubjectIds(),
      this.repo.syllabusDocumentsOfPaper(paperCode),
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
          topics: s.topics.map(topicJson),
        })),
      })),
    };
  }

  questions(filter: QuestionFilter, page: number, limit: number) {
    return this.cached(`questions:${JSON.stringify([filter, page, limit])}`, async () => {
      const { rows, total } = await this.repo.questions(filter, (page - 1) * limit, limit);
      return {
        items: rows.map(questionJson),
        meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      };
    });
  }

  question(id: string) {
    return this.cached(`question:${id}`, async () => {
      const row = await this.repo.question(id);
      if (!row) throw AppError.notFound('Question not found');
      return questionJson(row);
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
export function questionJson(q: QuestionRow) {
  return {
    id: q.id,
    paper: { code: q.paperCode, name: q.paperName },
    edition: { id: q.editionId, year: q.year, session: q.session },
    originalNumber: q.originalNumber,
    type: q.type,
    marks: q.marks,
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
