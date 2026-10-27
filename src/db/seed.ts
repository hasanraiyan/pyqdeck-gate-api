import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '@/db/db';

const SEED_DIR = path.resolve(__dirname, '../../seed');

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function load<T>(dir: string, name: string): Promise<T> {
  return JSON.parse(await readFile(path.join(dir, name), 'utf8')) as T;
}

/** An optional file of the seed folder: content that not every dataset carries. */
async function loadOptional<T>(dir: string, name: string): Promise<T | undefined> {
  try {
    return await load<T>(dir, name);
  } catch {
    return undefined;
  }
}

/**
 * Loads the placeholder content in `seed/` (the same files the app ships as
 * mock data). Safe to run again: it clears the content tables first, so the
 * database ends up exactly as the files describe. Never run it against a
 * database that holds real content.
 */
export async function seed(db: Db, dir = SEED_DIR) {
  const papers = await load<Json[]>(dir, 'papers.json');
  const editions = await load<Json[]>(dir, 'editions.json');
  const syllabus = await load<Record<string, Json>>(dir, 'syllabus.json');
  const questions = await load<Json[]>(dir, 'questions.json');
  const answers = await load<Record<string, Json>>(dir, 'answers.json');
  const documents = await load<Json[]>(dir, 'documents.json');
  const assets = await load<Json[]>(dir, 'assets.json');
  const solutions = (await loadOptional<Record<string, Json>>(dir, 'solutions.json')) ?? {};

  await db.transaction(async (tx) => {
    await tx.query(
      `truncate solutions, answers, question_topics, questions, documents, assets,
         syllabus_versions, paper_subjects, topics, subjects, editions, papers cascade`,
    );

    for (const [i, p] of papers.entries()) {
      await tx.query('insert into papers (id, code, name, sort_order) values ($1,$2,$3,$4)', [
        p.id,
        p.code,
        p.name,
        i,
      ]);
    }

    for (const e of editions) {
      await tx.query(
        `insert into editions (id, paper_code, year, session, organising_institute,
           duration_minutes, total_questions, total_marks, marking_scheme)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          e.id,
          e.paperCode,
          e.year,
          e.session ?? null,
          e.organisingInstitute ?? null,
          e.durationMinutes,
          e.totalQuestions,
          e.totalMarks,
          JSON.stringify(e.markingScheme),
        ],
      );
    }

    // Canonical subjects and topics, collected from every version's tree.
    const subjects = new Map<string, string>();
    const topics = new Map<string, { subject: string; parent: string | null; name: string }>();
    const paperSubjects = new Set<string>();
    const addTopics = (list: Json[], subject: string, parent: string | null) => {
      for (const t of list) {
        if (!topics.has(t.id)) topics.set(t.id, { subject, parent, name: t.name });
        addTopics(t.subtopics ?? [], subject, t.id);
      }
    };
    for (const [code, entry] of Object.entries(syllabus)) {
      for (const tree of Object.values<Json>(entry.trees)) {
        for (const section of tree.sections) {
          for (const s of section.subjects) {
            subjects.set(s.id, s.name);
            paperSubjects.add(`${code}\u0000${s.id}`);
            addTopics(s.topics, s.id, null);
          }
        }
      }
    }
    for (const [id, name] of subjects) {
      await tx.query('insert into subjects (id, name) values ($1,$2)', [id, name]);
    }
    // Parents before children: a topic's parent is always added first above.
    for (const [id, t] of topics) {
      await tx.query('insert into topics (id, subject_id, parent_id, name) values ($1,$2,$3,$4)', [
        id,
        t.subject,
        t.parent,
        t.name,
      ]);
    }
    for (const key of paperSubjects) {
      const [code, subject] = key.split('\u0000');
      await tx.query('insert into paper_subjects (paper_code, subject_id) values ($1,$2)', [
        code,
        subject,
      ]);
    }

    for (const [code, entry] of Object.entries(syllabus)) {
      for (const v of entry.versions as Json[]) {
        await tx.query(
          `insert into syllabus_versions (id, paper_code, label, from_year, to_year, tree)
           values ($1,$2,$3,$4,$5,$6)`,
          [v.id, code, v.label, v.fromYear, v.toYear, JSON.stringify(entry.trees[v.id])],
        );
      }
    }

    for (const d of documents) {
      await tx.query(
        `insert into documents (id, kind, edition_id, syllabus_version_id, title, official_url, source_page_url)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [
          d.id,
          d.kind,
          d.editionId ?? null,
          d.syllabusVersionId ?? null,
          d.title,
          d.officialUrl,
          d.sourcePageUrl ?? null,
        ],
      );
    }

    for (const a of assets) {
      await tx.query(
        'insert into assets (id, url, width, height, alt_text) values ($1,$2,$3,$4,$5)',
        [a.id, a.url, a.width ?? null, a.height ?? null, a.altText ?? null],
      );
    }

    for (const q of questions) {
      await tx.query(
        `insert into questions (id, edition_id, original_number, type, marks, negative_marks,
           content, options, source_document_id, source_page, version)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          q.id,
          q.edition.id,
          q.originalNumber,
          q.type,
          q.marks,
          q.negativeMarks ?? 0,
          JSON.stringify(q.content),
          JSON.stringify(q.options ?? []),
          q.source?.documentId ?? null,
          q.source?.page ?? null,
          q.version ?? 1,
        ],
      );
      for (const [position, t] of (q.topics as Json[]).entries()) {
        await tx.query(
          'insert into question_topics (question_id, topic_id, position) values ($1,$2,$3)',
          [q.id, t.id, position],
        );
      }
    }

    for (const a of Object.values(answers)) {
      await tx.query(
        `insert into answers (question_id, answer_key_version, type, correct_options,
           numeric_exact, numeric_min, numeric_max, unit, precision)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          a.questionId,
          a.answerKeyVersion,
          a.type,
          a.correctOptions ?? null,
          a.numeric?.exact ?? null,
          a.numeric?.min ?? null,
          a.numeric?.max ?? null,
          a.unit ?? null,
          a.precision ?? null,
        ],
      );
    }

    for (const [questionId, s] of Object.entries(solutions)) {
      await tx.query('insert into solutions (question_id, hints, body) values ($1,$2,$3)', [
        questionId,
        JSON.stringify(s.hints ?? []),
        s.body ? JSON.stringify(s.body) : null,
      ]);
    }
  });
}
