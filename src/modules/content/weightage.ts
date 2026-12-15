import type { EditionRow } from './content.repository';

export interface WeightageRow {
  editionId: string;
  type: string;
  marks: number;
  subjects: Record<string, string>;
}

type Scores = Record<string, number>;
type Types = Record<string, { questions: number; marks: number }>;

function add(scores: Scores, id: string, marks: number) {
  scores[id] = (scores[id] ?? 0) + marks;
}

/** A multi-tag question contributes its marks once, divided among distinct subjects.
 * A missing subject in a complete edition contributes zero. Never turn a draft,
 * partial import or absent year into an apparent zero-mark exam.
 */
export function weightage(
  paperCode: string,
  editions: Pick<EditionRow, 'id' | 'year' | 'totalQuestions' | 'totalMarks'>[],
  rows: WeightageRow[],
) {
  const byEdition = new Map<string, WeightageRow[]>();
  for (const row of rows) {
    const list = byEdition.get(row.editionId) ?? [];
    list.push(row);
    byEdition.set(row.editionId, list);
  }
  const subjects = new Map<string, string>();
  const years = new Map<number, { year: number; papers: number; subjectMarks: Scores }>();
  const papers = [];
  for (const e of editions) {
    const questions = byEdition.get(e.id);
    if (
      !questions?.length ||
      questions.length !== e.totalQuestions ||
      Math.abs(questions.reduce((sum, q) => sum + q.marks, 0) - e.totalMarks) > 1e-6
    )
      continue;
    const types: Types = Object.create(null);
    const subjectMarks: Scores = Object.create(null);
    for (const q of questions) {
      const group = (types[q.type] ??= { questions: 0, marks: 0 });
      group.questions++;
      group.marks += q.marks;
      const entries = Object.entries(q.subjects);
      if (!entries.length) entries.push(['_other', 'Unclassified']);
      for (const [id, name] of entries) {
        subjects.set(id, name);
        add(subjectMarks, id, q.marks / entries.length);
      }
    }
    papers.push({ editionId: e.id, year: e.year, types, subjectMarks });
    const annual = years.get(e.year) ?? {
      year: e.year,
      papers: 0,
      subjectMarks: Object.create(null),
    };
    annual.papers++;
    for (const [id, value] of Object.entries(subjectMarks)) add(annual.subjectMarks, id, value);
    years.set(e.year, annual);
  }
  const timeline = [...years.values()].sort((a, b) => a.year - b.year);
  for (const y of timeline) {
    for (const id of subjects.keys()) y.subjectMarks[id] = (y.subjectMarks[id] ?? 0) / y.papers;
  }
  return { paperCode, subjects: Object.fromEntries(subjects), editions: papers, years: timeline };
}
