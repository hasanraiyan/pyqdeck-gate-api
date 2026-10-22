import { AppError } from '@/common/errors/app-error';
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
  constructor(private readonly repo: ContentRepository) {}

  papers() {
    return this.repo.papers();
  }

  async editions(paperCode: string) {
    if (!(await this.repo.paperExists(paperCode))) throw AppError.notFound('Paper not found');
    return (await this.repo.editions(paperCode)).map(editionJson);
  }

  async edition(id: string) {
    const edition = await this.repo.edition(id);
    if (!edition) throw AppError.notFound('Edition not found');
    return editionJson(edition);
  }

  async syllabusVersions(paperCode: string) {
    if (!(await this.repo.paperExists(paperCode))) throw AppError.notFound('Paper not found');
    const versions = await this.repo.versions(paperCode);
    const docs = await this.repo.syllabusDocuments(versions.map((v) => v.id));
    return versions.map((v) =>
      versionJson(
        v,
        docs.find((d) => d.syllabusVersionId === v.id),
      ),
    );
  }

  /** The latest version when `versionId` is missing. Counts are computed here, never stored. */
  async syllabus(paperCode: string, versionId?: string) {
    const paper = await this.repo.paper(paperCode);
    if (!paper) throw AppError.notFound('Paper not found');
    const versions = await this.repo.versions(paperCode);
    const version = versionId ? versions.find((v) => v.id === versionId) : versions[0];
    if (!version) throw AppError.notFound('Syllabus version not found');

    const [hits, shared, docs] = await Promise.all([
      this.repo.topicHits(paperCode, version.fromYear, version.toYear),
      this.repo.sharedSubjectIds(),
      this.repo.syllabusDocuments([version.id]),
    ]);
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
      version: versionJson(version, docs[0]),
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

  async questions(filter: QuestionFilter, page: number, limit: number) {
    const { rows, total } = await this.repo.questions(filter, (page - 1) * limit, limit);
    const topics = await this.repo.topicsOf(rows.map((r) => r.id));
    return {
      items: rows.map((r) => questionJson(r, topics.get(r.id) ?? [])),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async question(id: string) {
    const row = await this.repo.question(id);
    if (!row) throw AppError.notFound('Question not found');
    const topics = await this.repo.topicsOf([id]);
    return questionJson(row, topics.get(id) ?? []);
  }

  async answer(questionId: string) {
    const row = await this.repo.answer(questionId);
    if (!row) throw AppError.notFound('Answer not found');
    return answerJson(row);
  }

  async answerKey(editionId: string) {
    if (!(await this.repo.edition(editionId))) throw AppError.notFound('Edition not found');
    return (await this.repo.answerKey(editionId)).map(answerJson);
  }

  async editionDocuments(editionId: string) {
    if (!(await this.repo.edition(editionId))) throw AppError.notFound('Edition not found');
    return (await this.repo.editionDocuments(editionId)).map(documentJson);
  }

  async syllabusDocuments(versionId: string) {
    if (!(await this.repo.version(versionId)))
      throw AppError.notFound('Syllabus version not found');
    return (await this.repo.syllabusDocuments([versionId])).map(documentJson);
  }

  /** Where an official document lives. The API never serves the file itself. */
  async documentUrl(id: string) {
    const doc = await this.repo.document(id);
    if (!doc) throw AppError.notFound('Document not found');
    return doc.officialUrl;
  }

  async asset(id: string) {
    const asset = await this.repo.asset(id);
    if (!asset) throw AppError.notFound('Asset not found');
    return asset;
  }
}

/** A question as the app reads it. Never carries an answer (FR-API-02). */
export function questionJson(
  q: QuestionRow,
  topics: { id: string; name: string; subject: string }[],
) {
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
    topics,
    ...(q.sourceDocumentId
      ? { source: { documentId: q.sourceDocumentId, page: q.sourcePage } }
      : {}),
    version: q.version,
  };
}
