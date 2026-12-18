import type { Db } from '@/db/db';
import type { WeightageRow } from './weightage';

export interface EditionTypeRow {
  editionId: string;
  type: string;
  questions: number;
  marks: number;
}

export interface PaperRow {
  id: string;
  code: string;
  name: string;
}

export interface EditionRow {
  id: string;
  paperCode: string;
  year: number;
  session: string | null;
  organisingInstitute: string | null;
  durationMinutes: number;
  totalQuestions: number;
  totalMarks: number;
  markingScheme: unknown;
}

export interface DocumentRow {
  id: string;
  kind: string;
  title: string;
  officialUrl: string;
  sourcePageUrl: string | null;
  editionId: string | null;
  syllabusVersionId: string | null;
}

export interface VersionRow {
  id: string;
  paperCode: string;
  label: string;
  fromYear: number;
  toYear: number;
  tree: SyllabusTree;
}

export interface TreeTopic {
  id: string;
  name: string;
  subtopics?: TreeTopic[];
}
export interface SyllabusTree {
  sections: {
    name: string;
    officialCode?: string | null;
    subjects: { id: string; name: string; topics: TreeTopic[] }[];
  }[];
}

export interface AssetRow {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
  altText: string | null;
}

export interface AnswerRow {
  questionId: string;
  type: string;
  answerKeyVersion: number;
  correctOptions: string[] | null;
  numericExact: number | null;
  numericMin: number | null;
  numericMax: number | null;
  unit: string | null;
  precision: number | null;
}

export interface SolutionRow {
  questionId: string;
  /** Content blocks per hint, easiest first. */
  hints: unknown[][];
  /** Content blocks of the worked solution; null when none was written. */
  body: unknown[] | null;
  version: number;
}

export interface QuestionRow {
  id: string;
  paperCode: string;
  paperName: string;
  editionId: string;
  year: number;
  session: string | null;
  originalNumber: number;
  type: string;
  marks: number;
  difficulty: string | null;
  negativeMarks: number;
  content: unknown;
  options: unknown;
  sourceDocumentId: string | null;
  sourcePage: number | null;
  version: number;
  topics: TopicRef[];
}

export interface TopicRef {
  id: string;
  name: string;
  subject: string;
}

export interface QuestionFilter {
  papers?: string[];
  edition?: string;
  year?: number;
  years?: number[];
  yearFrom?: number;
  yearTo?: number;
  session?: string;
  subjects?: string[];
  /** Any of these topics, each with its subtopics. */
  topics?: string[];
  type?: string;
  types?: string[];
  marks?: number;
  marksIn?: number[];
  difficulty?: string[];
  includeQuestionIds?: string[];
  excludeQuestionIds?: string[];
}

const EDITION_COLUMNS = `id, paper_code as "paperCode", year, session,
  organising_institute as "organisingInstitute", duration_minutes as "durationMinutes",
  total_questions as "totalQuestions", total_marks as "totalMarks",
  marking_scheme as "markingScheme"`;

const DOCUMENT_COLUMNS = `id, kind, title, official_url as "officialUrl",
  source_page_url as "sourcePageUrl", edition_id as "editionId",
  syllabus_version_id as "syllabusVersionId"`;

const VERSION_COLUMNS = `id, paper_code as "paperCode", label, from_year as "fromYear",
  to_year as "toYear", tree`;

/** All SQL for the read API. Published questions only. */
export class ContentRepository {
  constructor(private readonly db: Db) {}

  async papers(): Promise<PaperRow[]> {
    const { rows } = await this.db.query<PaperRow>(
      'select id, code, name from papers order by sort_order, code',
    );
    return rows;
  }

  async paperExists(code: string): Promise<boolean> {
    const { rows } = await this.db.query('select 1 from papers where code = $1', [code]);
    return rows.length > 0;
  }

  async paper(code: string): Promise<PaperRow | undefined> {
    const { rows } = await this.db.query<PaperRow>(
      'select id, code, name from papers where code = $1',
      [code],
    );
    return rows[0];
  }

  async weightageRows(paperCode: string): Promise<WeightageRow[]> {
    const { rows } = await this.db.query<WeightageRow>(
      `select q.edition_id as "editionId", q.type, q.marks::float8 as marks,
              coalesce(jsonb_object_agg(s.id,s.name) filter (where s.id is not null), '{}'::jsonb) as subjects,
              coalesce(jsonb_object_agg(t.id, jsonb_build_object('name', t.name, 'subjectId', t.subject_id)) filter (where t.id is not null), '{}'::jsonb) as topics
         from questions q
         join editions e on e.id=q.edition_id
         left join question_topics qt on qt.question_id=q.id
         left join topics t on t.id=qt.topic_id
         left join subjects s on s.id=t.subject_id
        where q.status='published' and e.paper_code=$1
        group by q.id order by q.edition_id,q.original_number`,
      [paperCode],
    );
    return rows;
  }

  async editions(paperCode: string): Promise<EditionRow[]> {
    const { rows } = await this.db.query<EditionRow>(
      `select ${EDITION_COLUMNS} from editions where paper_code = $1
       order by year desc, session nulls first`,
      [paperCode],
    );
    return rows;
  }

  async edition(id: string): Promise<EditionRow | undefined> {
    const { rows } = await this.db.query<EditionRow>(
      `select ${EDITION_COLUMNS} from editions where id = $1`,
      [id],
    );
    return rows[0];
  }

  async editionTypeTotals(filter: {
    paperCode?: string;
    editionId?: string;
  }): Promise<EditionTypeRow[]> {
    const byPaper = filter.paperCode !== undefined;
    const param = byPaper ? filter.paperCode : filter.editionId;
    if (!param) return [];
    const { rows } = await this.db.query<EditionTypeRow>(
      `select q.edition_id as "editionId", q.type,
              count(*)::int as questions,
              sum(q.marks)::float8 as marks
         from questions q
         join editions e on e.id = q.edition_id
        where q.status = 'published'
          and ${byPaper ? 'e.paper_code = $1' : 'q.edition_id = $1'}
        group by q.edition_id, q.type`,
      [param],
    );
    return rows;
  }

  async versions(paperCode: string): Promise<VersionRow[]> {
    const { rows } = await this.db.query<VersionRow>(
      `select ${VERSION_COLUMNS} from syllabus_versions where paper_code = $1
       order by to_year desc, from_year desc`,
      [paperCode],
    );
    return rows;
  }

  async version(id: string): Promise<VersionRow | undefined> {
    const { rows } = await this.db.query<VersionRow>(
      `select ${VERSION_COLUMNS} from syllabus_versions where id = $1`,
      [id],
    );
    return rows[0];
  }

  /** The syllabus PDF document of each version. */
  async syllabusDocuments(versionIds: string[]): Promise<DocumentRow[]> {
    if (versionIds.length === 0) return [];
    const { rows } = await this.db.query<DocumentRow>(
      `select ${DOCUMENT_COLUMNS} from documents
       where kind = 'syllabus' and syllabus_version_id = any($1) order by id`,
      [versionIds],
    );
    return rows;
  }

  /** The syllabus PDF document of every version of a paper, in one query. */
  async syllabusDocumentsOfPaper(paperCode: string): Promise<DocumentRow[]> {
    const { rows } = await this.db.query<DocumentRow>(
      `select ${DOCUMENT_COLUMNS} from documents
       where kind = 'syllabus'
         and syllabus_version_id in (select id from syllabus_versions where paper_code = $1)
       order by id`,
      [paperCode],
    );
    return rows;
  }

  async editionDocuments(editionId: string): Promise<DocumentRow[]> {
    const { rows } = await this.db.query<DocumentRow>(
      `select ${DOCUMENT_COLUMNS} from documents where edition_id = $1
       order by kind desc, id`, // question paper before answer key
      [editionId],
    );
    return rows;
  }

  async document(id: string): Promise<DocumentRow | undefined> {
    const { rows } = await this.db.query<DocumentRow>(
      `select ${DOCUMENT_COLUMNS} from documents where id = $1`,
      [id],
    );
    return rows[0];
  }

  async asset(id: string): Promise<AssetRow | undefined> {
    const { rows } = await this.db.query<AssetRow>(
      `select id, url, width, height, alt_text as "altText" from assets where id = $1`,
      [id],
    );
    return rows[0];
  }

  /** Assets by id, in no particular order. Unknown ids are left out. */
  async assetsByIds(ids: string[]): Promise<AssetRow[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.db.query<AssetRow>(
      `select id, url, width, height, alt_text as "altText" from assets where id = any($1)`,
      [ids],
    );
    return rows;
  }

  /** Answers of published questions by question id, in no particular order. */
  async answersByIds(ids: string[]): Promise<AnswerRow[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.db.query<AnswerRow>(
      `${ANSWER_SELECT} join questions q on q.id = a.question_id
       where a.question_id = any($1) and q.status = 'published'`,
      [ids],
    );
    return rows;
  }

  /** Every published question of an edition in original order (one edition is at most a few dozen). */
  async editionQuestions(editionId: string): Promise<QuestionRow[]> {
    const { rows } = await this.db.query<QuestionRow>(
      `${QUESTION_SELECT} where q.edition_id = $1 and q.status = 'published'
       order by q.original_number`,
      [editionId],
    );
    return rows;
  }

  /**
   * Cheap fingerprint of the content: it changes when something is imported, added, renamed or removed
   * (papers and editions are small, so their text is part of it; the rest is covered by counts and import times).
   * Apps compare it to know whether what they stored on the device is still current.
   */
  async contentStamp(): Promise<string> {
    const { rows } = await this.db.query<{ stamp: string }>(
      `select concat_ws(':',
         (select count(*) from papers),
         (select count(*) from editions),
         (select count(*) from questions where status = 'published'),
         (select count(*) from answers),
         (select coalesce(sum(version), 0) from solutions),
         (select count(*) from assets),
         (select count(*) from syllabus_versions),
         (select md5(coalesce(string_agg(code || ':' || name || ':' || sort_order, ',' order by code), ''))
            from papers),
         (select md5(coalesce(string_agg(id || ':' || year || ':' || coalesce(session, '') || ':' ||
            duration_minutes || ':' || total_questions || ':' || total_marks || ':' || marking_scheme::text,
            ',' order by id), '')) from editions),
         (select coalesce(max(imported_at)::text, '') from content_hashes)
       ) as stamp`,
    );
    return rows[0]?.stamp ?? '';
  }

  /** Subject ids that appear in more than one paper's syllabus. */
  async sharedSubjectIds(): Promise<Set<string>> {
    const { rows } = await this.db.query<{ id: string }>(
      `select subject_id as id from paper_subjects group by subject_id
       having count(distinct paper_code) > 1`,
    );
    return new Set(rows.map((r) => r.id));
  }

  /**
   * (question, topic) pairs of a paper's published questions in a year range.
   * The caller rolls them up the tree, so a question that touches two topics
   * of one subject is still counted once for that subject.
   */
  async topicHits(
    paperCode: string,
    fromYear: number,
    toYear: number,
  ): Promise<{ questionId: string; topicId: string }[]> {
    const { rows } = await this.db.query<{ questionId: string; topicId: string }>(
      `select qt.question_id as "questionId", qt.topic_id as "topicId"
       from question_topics qt
       join questions q on q.id = qt.question_id
       join editions e on e.id = q.edition_id
       where q.status = 'published' and e.paper_code = $1 and e.year between $2 and $3`,
      [paperCode, fromYear, toYear],
    );
    return rows;
  }

  /**
   * Earliest and latest published edition years per topic for a paper across all years.
   */
  async topicYearRanges(
    paperCode: string,
  ): Promise<{ topicId: string; minYear: number; maxYear: number }[]> {
    const { rows } = await this.db.query<{ topicId: string; minYear: number; maxYear: number }>(
      `select qt.topic_id as "topicId",
              min(e.year)::int as "minYear",
              max(e.year)::int as "maxYear"
       from question_topics qt
       join questions q on q.id = qt.question_id
       join editions e on e.id = q.edition_id
       where q.status = 'published' and e.paper_code = $1
       group by qt.topic_id`,
      [paperCode],
    );
    return rows;
  }

  /** Matching published questions for custom test generation (`FR-CST-BE-03`). */
  async customTestCandidates(filter: QuestionFilter): Promise<QuestionRow[]> {
    const { where, params } = buildWhere(filter);
    const { rows } = await this.db.query<QuestionRow>(
      `${QUESTION_SELECT} ${where}
       order by e.year desc, e.paper_code, e.session nulls first, q.original_number`,
      params,
    );
    return rows;
  }

  async questions(
    filter: QuestionFilter,
    offset: number,
    limit: number,
  ): Promise<{ rows: QuestionRow[]; total: number }> {
    const { where, params } = buildWhere(filter);
    // Independent of each other, so they share one round trip.
    const [total, page] = await Promise.all([
      this.db.query<{ total: number }>(
        `select count(*)::int as total from questions q
         join editions e on e.id = q.edition_id ${where}`,
        params,
      ),
      this.db.query<QuestionRow>(
        `${QUESTION_SELECT} ${where}
         order by e.year desc, e.paper_code, e.session nulls first, q.original_number
         limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, limit, offset],
      ),
    ]);
    return { rows: page.rows, total: total.rows[0]?.total ?? 0 };
  }

  async question(id: string): Promise<QuestionRow | undefined> {
    const { rows } = await this.db.query<QuestionRow>(
      `${QUESTION_SELECT} where q.id = $1 and q.status = 'published'`,
      [id],
    );
    return rows[0];
  }

  /** Published questions by id, in no particular order. */
  async questionsByIds(ids: string[]): Promise<QuestionRow[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.db.query<QuestionRow>(
      `${QUESTION_SELECT} where q.id = any($1) and q.status = 'published'`,
      [ids],
    );
    return rows;
  }

  async answer(questionId: string): Promise<AnswerRow | undefined> {
    const { rows } = await this.db.query<AnswerRow>(
      `${ANSWER_SELECT} join questions q on q.id = a.question_id
       where a.question_id = $1 and q.status = 'published'`,
      [questionId],
    );
    return rows[0];
  }

  async answerKey(editionId: string): Promise<AnswerRow[]> {
    const { rows } = await this.db.query<AnswerRow>(
      `${ANSWER_SELECT} join questions q on q.id = a.question_id
       where q.edition_id = $1 and q.status = 'published' order by q.original_number`,
      [editionId],
    );
    return rows;
  }

  /** Hints and solution of a published question; undefined when none were written. */
  async solution(questionId: string): Promise<SolutionRow | undefined> {
    const { rows } = await this.db.query<SolutionRow>(
      `select s.question_id as "questionId", s.hints, s.body, s.version
       from solutions s join questions q on q.id = s.question_id
       where s.question_id = $1 and q.status = 'published'`,
      [questionId],
    );
    return rows[0];
  }

  async publishedQuestionExists(id: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `select 1 from questions where id = $1 and status = 'published'`,
      [id],
    );
    return rows.length > 0;
  }
}

const QUESTION_SELECT = `select q.id, e.paper_code as "paperCode", p.name as "paperName",
    q.edition_id as "editionId", e.year, e.session, q.original_number as "originalNumber",
    q.type, q.marks, q.difficulty, q.negative_marks as "negativeMarks", q.content, q.options,
    q.source_document_id as "sourceDocumentId", q.source_page as "sourcePage", q.version,
    coalesce((select json_agg(json_build_object('id', t.id, 'name', t.name, 'subject', s.name)
                              order by qt.position, t.id)
              from question_topics qt
              join topics t on t.id = qt.topic_id
              join subjects s on s.id = t.subject_id
              where qt.question_id = q.id), '[]'::json) as topics
  from questions q
  join editions e on e.id = q.edition_id
  join papers p on p.code = e.paper_code`;

const ANSWER_SELECT = `select a.question_id as "questionId", a.type,
    a.answer_key_version as "answerKeyVersion", a.correct_options as "correctOptions",
    a.numeric_exact as "numericExact", a.numeric_min as "numericMin",
    a.numeric_max as "numericMax", a.unit, a.precision
  from answers a`;

/** WHERE clause for the question list. Filters combine with AND. */
export function buildWhere(f: QuestionFilter) {
  const params: unknown[] = [];
  const clauses = [`q.status = 'published'`];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    clauses.push(sql.replace('?', `$${params.length}`));
  };
  if (f.papers?.length) add('e.paper_code = any(?)', f.papers);
  if (f.edition) add('q.edition_id = ?', f.edition);
  const years = f.years?.length ? f.years : f.year !== undefined ? [f.year] : undefined;
  if (years?.length) add('e.year = any(?::int[])', years);
  if (f.yearFrom !== undefined) add('e.year >= ?', f.yearFrom);
  if (f.yearTo !== undefined) add('e.year <= ?', f.yearTo);
  if (f.session) add('e.session = ?', f.session);
  const types = f.types?.length ? f.types : f.type ? [f.type] : undefined;
  if (types?.length) add('q.type = any(?::text[])', types);
  const marksIn = f.marksIn?.length ? f.marksIn : f.marks !== undefined ? [f.marks] : undefined;
  if (marksIn?.length) add('q.marks = any(?::double precision[])', marksIn);
  if (f.difficulty?.length) add('q.difficulty = any(?::text[])', f.difficulty);
  if (f.includeQuestionIds?.length) add('q.id = any(?::text[])', f.includeQuestionIds);
  if (f.excludeQuestionIds?.length) add('not (q.id = any(?::text[]))', f.excludeQuestionIds);
  if (f.subjects?.length) {
    add(
      `exists (select 1 from question_topics qt join topics t on t.id = qt.topic_id
               where qt.question_id = q.id and t.subject_id = any(?))`,
      f.subjects,
    );
  }
  if (f.topics?.length) {
    // A topic includes all its subtopics.
    add(
      `exists (select 1 from question_topics qt where qt.question_id = q.id and qt.topic_id in (
         with recursive tree as (
           select id from topics where id = any(?)
           union all
           select c.id from topics c join tree on c.parent_id = tree.id
         ) select id from tree))`,
      f.topics,
    );
  }
  return { where: `where ${clauses.join(' and ')}`, params };
}
