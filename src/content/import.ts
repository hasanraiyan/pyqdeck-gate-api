import { createHash } from 'node:crypto';
import type { Db } from '@/db/db';
import { questionId, type Content, type LoadedEdition } from '@/content/load';
import type { SyllabusFile, TopicNode } from '@/content/schema';

export interface ImportOptions {
  /** Make the imported questions visible to the app. Otherwise new ones stay drafts. */
  publish?: boolean;
  /** Delete questions of an edition that are no longer in its file. */
  prune?: boolean;
  /** Write everything again, even what the last import already wrote. */
  force?: boolean;
  /** Only these editions, by folder name (CS-2025-set-2) or id (ed_cs_2025_set_2). */
  editions?: string[];
}

export interface ImportSummary {
  papers: number;
  syllabusVersions: number;
  editions: number;
  questions: number;
  /** Questions whose hints or solution were written from `solutions.json`. */
  solutions: number;
  published: number;
  pruned: number;
  /** Editions, syllabus files and the asset list that were left alone because they did not change. */
  skipped: number;
}

/** Every content table, children first. Used by the reset command. */
export const CONTENT_TABLES = [
  'solutions',
  'answers',
  'question_topics',
  'questions',
  'documents',
  'assets',
  'syllabus_versions',
  'paper_subjects',
  'topics',
  'subjects',
  'editions',
  'papers',
  'content_hashes',
];

export async function resetContent(db: Db) {
  await db.query(`truncate ${CONTENT_TABLES.join(', ')} cascade`);
}

export async function contentCounts(db: Db) {
  const counts: Record<string, number> = {};
  for (const t of [
    'papers',
    'editions',
    'subjects',
    'topics',
    'syllabus_versions',
    'questions',
    'answers',
  ]) {
    const r = await db.query<{ n: number }>(`select count(*)::int as n from ${t}`);
    counts[t] = r.rows[0]?.n ?? 0;
  }
  const pub = await db.query<{ n: number }>(
    `select count(*)::int as n from questions where status = 'published'`,
  );
  counts.published = pub.rows[0]?.n ?? 0;
  return counts;
}

const json = (v: unknown) => JSON.stringify(v);

const hashOf = (v: unknown) => createHash('sha256').update(json(v)).digest('hex');

const editionPart = (e: LoadedEdition, options: ImportOptions) => ({
  file: e.file,
  scheme: e.scheme,
  questions: e.questions,
  publish: options.publish ?? false,
  prune: options.prune ?? false,
});

/**
 * Hints and solutions are hashed apart from the edition, so editing only them
 * does not write the edition's questions again.
 */
const hasSolutions = (e: LoadedEdition, stored: Map<string, string>) =>
  e.solutions.length > 0 || stored.has(`solutions:${e.id}`);

/** Which editions, syllabus files and assets an import would write now. Reads only. */
export async function pendingChanges(db: Db, content: Content, options: ImportOptions = {}) {
  const stored = new Map(
    (
      await db.query<{ kind: string; id: string; hash: string }>(
        'select kind, id, hash from content_hashes',
      )
    ).rows.map((r) => [`${r.kind}:${r.id}`, r.hash]),
  );
  const parts: [string, string, unknown][] = [
    ...content.syllabi.map((s) => ['syllabus', s.id, s] as [string, string, unknown]),
    ['assets', 'all', content.assets],
    ...selectEditions(content, options).flatMap((e) => {
      const out: [string, string, unknown][] = [['edition', e.id, editionPart(e, options)]];
      if (hasSolutions(e, stored)) out.push(['solutions', e.id, e.solutions]);
      return out;
    }),
  ];
  const changed = parts
    .filter(([kind, id, v]) => options.force || stored.get(`${kind}:${id}`) !== hashOf(v))
    .map(([kind, id]) => `${kind} ${id}`);
  return { changed, unchanged: parts.length - changed.length };
}

function selectEditions(content: Content, options: ImportOptions) {
  if (!options.editions?.length) return content.editions;
  const wanted = options.editions.map((w) => w.toLowerCase());
  const match = (e: LoadedEdition) =>
    wanted.includes(e.folder.toLowerCase()) || wanted.includes(e.id);
  const unknown = wanted.filter(
    (w) => !content.editions.some((e) => e.folder.toLowerCase() === w || e.id === w),
  );
  if (unknown.length > 0)
    throw new Error(`No such edition in content/editions: ${unknown.join(', ')}`);
  return content.editions.filter(match);
}

/**
 * Writes loaded content to the database in one transaction. Safe to run
 * again: rows are matched by id and updated, nothing is deleted unless
 * `prune` is set. Large lists go in as one JSON parameter, so the number of
 * round trips does not grow with the number of questions.
 *
 * An edition, a syllabus file or the asset list whose content is the same as
 * at the last import is skipped (see `content_hashes`), unless `force` is set.
 */
export async function importContent(
  db: Db,
  content: Content,
  options: ImportOptions = {},
): Promise<ImportSummary> {
  const summary: ImportSummary = {
    papers: 0,
    syllabusVersions: 0,
    editions: 0,
    questions: 0,
    solutions: 0,
    published: 0,
    pruned: 0,
    skipped: 0,
  };

  const editions = selectEditions(content, options);

  await db.transaction(async (tx) => {
    const stored = new Map(
      (
        await tx.query<{ kind: string; id: string; hash: string }>(
          'select kind, id, hash from content_hashes',
        )
      ).rows.map((r) => [`${r.kind}:${r.id}`, r.hash]),
    );
    // True when this part is new or changed; records its hash so the next run can skip it.
    const changed = async (kind: string, id: string, value: unknown) => {
      const hash = hashOf(value);
      if (!options.force && stored.get(`${kind}:${id}`) === hash) {
        summary.skipped++;
        return false;
      }
      await tx.query(
        `insert into content_hashes (kind, id, hash) values ($1,$2,$3)
         on conflict (kind, id) do update set hash = excluded.hash, imported_at = now()`,
        [kind, id, hash],
      );
      return true;
    };

    for (const [i, p] of content.papers.entries()) {
      await tx.query(
        `insert into papers (id, code, name, sort_order) values ($1,$2,$3,$4)
         on conflict (code) do update set name = excluded.name, sort_order = excluded.sort_order`,
        [`p_${p.code.toLowerCase()}`, p.code, p.name, i],
      );
      summary.papers++;
    }

    for (const s of content.syllabi) {
      if (!(await changed('syllabus', s.id, s))) continue;
      await importSyllabus(tx, s);
      summary.syllabusVersions++;
    }

    if (await changed('assets', 'all', content.assets)) {
      for (const a of content.assets) {
        await tx.query(
          `insert into assets (id, url, width, height, alt_text) values ($1,$2,$3,$4,$5)
           on conflict (id) do update set url = excluded.url, width = excluded.width,
             height = excluded.height, alt_text = excluded.alt_text`,
          [a.id, a.url, a.width ?? null, a.height ?? null, a.altText ?? null],
        );
      }
    }

    for (const e of editions) {
      const solutionsChanged = hasSolutions(e, stored)
        ? await changed('solutions', e.id, e.solutions)
        : false;
      const editionChanged = await changed('edition', e.id, editionPart(e, options));
      if (!editionChanged && !solutionsChanged) continue;
      if (editionChanged) {
        const done = await importEdition(tx, e, options);
        summary.editions++;
        summary.questions += done.questions;
        summary.published += done.published;
        summary.pruned += done.pruned;
      }
      if (solutionsChanged) {
        await importSolutions(tx, e);
        summary.solutions += e.solutions.length;
      }
    }
  });

  return summary;
}

async function importSyllabus(tx: Db, s: SyllabusFile) {
  const subjects: { id: string; name: string }[] = [];
  const topics: { id: string; subject_id: string; parent_id: string | null; name: string }[] = [];
  const walk = (nodes: TopicNode[], subject: string, parent: string | null) => {
    for (const n of nodes) {
      topics.push({ id: n.id, subject_id: subject, parent_id: parent, name: n.name });
      walk(n.subtopics ?? [], subject, n.id);
    }
  };
  for (const section of s.sections) {
    for (const subject of section.subjects) {
      subjects.push({ id: subject.id, name: subject.name });
      walk(subject.topics, subject.id, null);
    }
  }

  // A topic id belongs to one subject for good: moving it would change what
  // existing questions mean.
  const existing = await tx.query<{ id: string; subject_id: string }>(
    'select id, subject_id from topics where id = any($1)',
    [topics.map((t) => t.id)],
  );
  const owner = new Map(existing.rows.map((r) => [r.id, r.subject_id]));
  for (const t of topics) {
    const was = owner.get(t.id);
    if (was && was !== t.subject_id) {
      throw new Error(
        `Topic "${t.id}" already belongs to subject "${was}", so it cannot move to "${t.subject_id}"`,
      );
    }
  }

  await tx.query(
    `insert into subjects (id, name) select x.id, x.name from jsonb_to_recordset($1::jsonb) as x(id text, name text)
     on conflict (id) do update set name = excluded.name`,
    [json(subjects)],
  );
  // The parent foreign key is checked when the statement ends, so row order does not matter.
  await tx.query(
    `insert into topics (id, subject_id, parent_id, name)
     select x.id, x.subject_id, x.parent_id, x.name
     from jsonb_to_recordset($1::jsonb) as x(id text, subject_id text, parent_id text, name text)
     on conflict (id) do update set name = excluded.name, parent_id = excluded.parent_id`,
    [json(topics)],
  );
  await tx.query(
    `insert into paper_subjects (paper_code, subject_id)
     select $1, x.id from jsonb_to_recordset($2::jsonb) as x(id text) on conflict do nothing`,
    [s.paper, json(subjects)],
  );

  const tree = {
    sections: s.sections.map((section) => ({
      name: section.name,
      officialCode: section.officialCode ?? null,
      subjects: section.subjects.map((subject) => ({
        id: subject.id,
        name: subject.name,
        topics: subject.topics,
      })),
    })),
  };
  await tx.query(
    `insert into syllabus_versions (id, paper_code, label, from_year, to_year, tree)
     values ($1,$2,$3,$4,$5,$6)
     on conflict (id) do update set paper_code = excluded.paper_code, label = excluded.label,
       from_year = excluded.from_year, to_year = excluded.to_year, tree = excluded.tree`,
    [s.id, s.paper, s.label, s.fromYear, s.toYear, json(tree)],
  );
  if (s.documentUrl) {
    await tx.query(
      `insert into documents (id, kind, syllabus_version_id, title, official_url)
       values ($1,'syllabus',$2,$3,$4)
       on conflict (id) do update set title = excluded.title, official_url = excluded.official_url`,
      [`doc_${s.id}`, s.id, `${s.paper} ${s.label}`, s.documentUrl],
    );
  }
}

async function importEdition(tx: Db, e: LoadedEdition, options: ImportOptions) {
  const f = e.file;
  await tx.query(
    `insert into editions (id, paper_code, year, session, organising_institute, duration_minutes,
       total_questions, total_marks, marking_scheme)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (id) do update set paper_code = excluded.paper_code, year = excluded.year,
       session = excluded.session, organising_institute = excluded.organising_institute,
       duration_minutes = excluded.duration_minutes, total_questions = excluded.total_questions,
       total_marks = excluded.total_marks, marking_scheme = excluded.marking_scheme`,
    [
      e.id,
      e.paper,
      f.year,
      f.session ?? null,
      f.organisingInstitute ?? null,
      f.durationMinutes,
      f.totalQuestions,
      f.totalMarks,
      json(e.scheme),
    ],
  );

  const docIds: Record<string, string> = {};
  for (const d of f.documents) {
    const id = `doc_${e.id.slice(3)}_${d.kind === 'question_paper' ? 'qp' : 'key'}`;
    docIds[d.kind] = id;
    await tx.query(
      `insert into documents (id, kind, edition_id, title, official_url, source_page_url)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (id) do update set title = excluded.title, official_url = excluded.official_url,
         source_page_url = excluded.source_page_url`,
      [id, d.kind, e.id, d.title, d.officialUrl, d.sourcePageUrl ?? null],
    );
  }

  const rows = e.questions.map((q) => {
    const rule = e.scheme.rules.find((r) => r.type === q.type && r.marks === q.marks);
    return {
      id: questionId(e.id, q.n),
      edition_id: e.id,
      original_number: q.n,
      type: q.type,
      marks: q.marks,
      difficulty: q.difficulty ?? null,
      negative_marks: q.negativeMarks ?? rule?.negativeMarks ?? 0,
      content: q.content,
      options: q.options ?? [],
      source_document_id: q.page ? (docIds.question_paper ?? null) : null,
      source_page: q.page && docIds.question_paper ? q.page : null,
    };
  });

  let published = 0;
  if (rows.length > 0) {
    // New questions are drafts; an existing one keeps its status, unless --publish.
    const status = options.publish ? 'published' : 'draft';
    await tx.query(
      `insert into questions (id, edition_id, original_number, type, marks, difficulty, negative_marks, content,
         options, source_document_id, source_page, status)
       select x.id, x.edition_id, x.original_number, x.type, x.marks, x.difficulty, x.negative_marks, x.content,
         x.options, x.source_document_id, x.source_page, $2
       from jsonb_to_recordset($1::jsonb) as x(id text, edition_id text, original_number int, type text,
         marks float8, difficulty text, negative_marks float8, content jsonb, options jsonb, source_document_id text, source_page int)
       on conflict (id) do update set edition_id = excluded.edition_id,
         original_number = excluded.original_number, type = excluded.type, marks = excluded.marks,
         difficulty = excluded.difficulty, negative_marks = excluded.negative_marks, content = excluded.content, options = excluded.options,
         source_document_id = excluded.source_document_id, source_page = excluded.source_page,
         version = questions.version + 1,
         status = case when $3::boolean then 'published' else questions.status end`,
      [json(rows), status, options.publish ?? false],
    );
    if (options.publish) published = rows.length;

    const ids = rows.map((r) => r.id);
    await tx.query('delete from question_topics where question_id = any($1)', [ids]);
    const links = e.questions.flatMap((q) =>
      q.topics.map((t, position) => ({
        question_id: questionId(e.id, q.n),
        topic_id: t,
        position,
      })),
    );
    await tx.query(
      `insert into question_topics (question_id, topic_id, position)
       select x.question_id, x.topic_id, x.position
       from jsonb_to_recordset($1::jsonb) as x(question_id text, topic_id text, position int)`,
      [json(links)],
    );

    const answers = e.questions.map((q) => {
      const a = q.answer as {
        options?: string[];
        exact?: number;
        min?: number;
        max?: number;
        unit?: string;
        precision?: number;
      };
      return {
        question_id: questionId(e.id, q.n),
        type: q.type,
        correct_options: a.options ?? null,
        numeric_exact: a.exact ?? null,
        numeric_min: a.exact === undefined ? (a.min ?? null) : null,
        numeric_max: a.exact === undefined ? (a.max ?? null) : null,
        unit: a.unit ?? null,
        precision: a.precision ?? null,
      };
    });
    await tx.query(
      `insert into answers (question_id, answer_key_version, type, correct_options, numeric_exact,
         numeric_min, numeric_max, unit, precision)
       select x.question_id, 1, x.type,
         case when x.correct_options is null then null
              else array(select jsonb_array_elements_text(x.correct_options)) end,
         x.numeric_exact, x.numeric_min, x.numeric_max, x.unit, x.precision
       from jsonb_to_recordset($1::jsonb) as x(question_id text, type text, correct_options jsonb,
         numeric_exact float8, numeric_min float8, numeric_max float8, unit text, precision int)
       on conflict (question_id) do update set type = excluded.type,
         correct_options = excluded.correct_options, numeric_exact = excluded.numeric_exact,
         numeric_min = excluded.numeric_min, numeric_max = excluded.numeric_max, unit = excluded.unit,
         precision = excluded.precision,
         answer_key_version = answers.answer_key_version + 1`,
      [json(answers)],
    );
  }

  // Hints and solutions are written by `importSolutions`, under their own
  // hash, so a hint edit does not rewrite the questions above.

  let pruned = 0;
  if (options.prune) {
    const del = await tx.query<{ id: string }>(
      'delete from questions where edition_id = $1 and not (id = any($2)) returning id',
      [e.id, rows.map((r) => r.id)],
    );
    pruned = del.rows.length;
  }
  return { questions: rows.length, published, pruned };
}

/**
 * Writes the edition's `solutions.json`. An entry removed from the file is
 * removed here too, so the file stays the source of truth.
 */
async function importSolutions(tx: Db, e: LoadedEdition) {
  const rows = e.solutions.map((s) => ({
    question_id: questionId(e.id, s.n),
    hints: s.hints,
    body: s.solution,
  }));
  if (rows.length > 0) {
    await tx.query(
      `insert into solutions (question_id, hints, body)
       select x.question_id, x.hints, x.body
       from jsonb_to_recordset($1::jsonb) as x(question_id text, hints jsonb, body jsonb)
       on conflict (question_id) do update set hints = excluded.hints, body = excluded.body,
         version = solutions.version + 1, updated_at = now()`,
      [json(rows)],
    );
  }
  // An emptied file removes every solution the edition had.
  await tx.query(
    `delete from solutions s using questions q
     where s.question_id = q.id and q.edition_id = $1 and not (s.question_id = any($2))`,
    [e.id, rows.map((r) => r.question_id)],
  );
}

export async function setEditionStatus(
  db: Db,
  editionIdValue: string,
  status: 'draft' | 'published',
) {
  const r = await db.query<{ id: string }>(
    'update questions set status = $2 where edition_id = $1 returning id',
    [editionIdValue, status],
  );
  return r.rows.length;
}
