import { z } from 'zod';

/**
 * File formats of the content folder (see CONTENT.md). Everything a person
 * writes by hand has a short form; `normalise` turns it into the full form.
 */

const blockObject = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('text'), text: z.string() }),
  z.looseObject({ type: z.literal('markdown'), text: z.string() }),
  z.looseObject({
    type: z.literal('math'),
    value: z.string(),
    display: z.boolean().default(false),
  }),
  z.looseObject({ type: z.literal('code'), value: z.string(), language: z.string().optional() }),
  z.looseObject({ type: z.literal('pseudocode'), value: z.string() }),
  z.looseObject({
    type: z.literal('table'),
    header: z.array(z.string()).default([]),
    rows: z.array(z.array(z.string())),
  }),
  z.looseObject({ type: z.literal('image'), assetId: z.string(), caption: z.string().optional() }),
]);
export type Block = z.infer<typeof blockObject>;

/** A string is one plain text block. */
const blockOrText = z.union([
  z.string().transform((text): Block => ({ type: 'text', text })),
  blockObject,
]);
const blocks = z.union([
  z.string().transform((text): Block[] => [{ type: 'text', text }]),
  z.array(blockOrText).min(1),
]);

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'use lowercase letters, digits, - and _');

export const papersFile = z.array(
  z.object({
    code: z.string().regex(/^[A-Z]{2,4}$/, 'paper code like CS or DA'),
    name: z.string().min(1),
  }),
);

export interface TopicNode {
  id: string;
  name: string;
  subtopics?: TopicNode[];
}
const topicNode: z.ZodType<TopicNode> = z.lazy(() =>
  z.object({ id, name: z.string().min(1), subtopics: z.array(topicNode).optional() }),
);

export const syllabusFile = z.object({
  paper: z.string(),
  id,
  label: z.string().min(1),
  fromYear: z.number().int(),
  toYear: z.number().int(),
  /** Official syllabus PDF. */
  documentUrl: z.url().optional(),
  sections: z
    .array(
      z.object({
        name: z.string().min(1),
        officialCode: z.string().optional(),
        subjects: z
          .array(z.object({ id, name: z.string().min(1), topics: z.array(topicNode).min(1) }))
          .min(1),
      }),
    )
    .min(1),
});
export type SyllabusFile = z.infer<typeof syllabusFile>;

const questionType = z.enum(['MCQ', 'MSQ', 'NAT']);
export type QuestionType = z.infer<typeof questionType>;

const rule = z.object({
  type: questionType,
  marks: z.number().positive(),
  negativeMarks: z.number().min(0),
  partialMarking: z.boolean().default(false),
});

export const editionFile = z.object({
  paper: z.string(),
  year: z.number().int(),
  session: z.string().optional(),
  organisingInstitute: z.string().optional(),
  durationMinutes: z.number().int().positive().default(180),
  totalQuestions: z.number().int().positive().default(65),
  totalMarks: z.number().positive().default(100),
  /** Leave out for the standard GATE scheme. */
  markingScheme: z.object({ rules: z.array(rule).min(1) }).optional(),
  documents: z
    .array(
      z.object({
        kind: z.enum(['question_paper', 'answer_key']),
        title: z.string().min(1),
        officialUrl: z.url(),
        sourcePageUrl: z.url().optional(),
      }),
    )
    .default([]),
});
export type EditionFile = z.infer<typeof editionFile>;

const label = z.string().regex(/^[A-F]$/, 'option label A to F');
const optionContent = blocks;

/** One shape for every kind of answer: option labels, or a number, or a range. */
export interface Answer {
  options?: string[];
  exact?: number;
  min?: number;
  max?: number;
  unit?: string;
  precision?: number;
}

const answer: z.ZodType<Answer, unknown> = z.union([
  // "A", ["A", "C"], or { options: ["A"] }
  label.transform((o): Answer => ({ options: [o] })),
  z
    .array(label)
    .min(1)
    .transform((options): Answer => ({ options })),
  z.object({ options: z.array(label).min(1) }),
  // 12, or { exact: 12 }, or { min: 11.9, max: 12.1 }
  z.number().transform((exact): Answer => ({ exact })),
  z.object({
    exact: z.number().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    unit: z.string().optional(),
    precision: z.number().int().min(0).optional(),
  }),
]);

export const questionsFile = z.array(
  z.object({
    n: z.number().int().positive(),
    type: questionType,
    marks: z.number().positive(),
    /** Only when the edition's scheme should not decide it. */
    negativeMarks: z.number().min(0).optional(),
    content: blocks,
    /** { A: "...", B: [blocks] } or [{ label, content }] */
    options: z
      .union([
        z
          .record(label, optionContent)
          .transform((m) => Object.entries(m).map(([l, content]) => ({ label: l, content }))),
        z.array(z.object({ label, content: optionContent })),
      ])
      .optional(),
    topics: z.array(id).min(1),
    answer,
    /** Page of the question paper PDF. */
    page: z.number().int().positive().optional(),
  }),
);
export type QuestionInput = z.infer<typeof questionsFile>[number];

export const assetsFile = z.array(
  z.object({
    id,
    /** A full address, or a path like /static/images/x.png served by the API. */
    url: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    altText: z.string().optional(),
  }),
);

/** The standard GATE scheme: MCQ loses a third (1 mark) or two thirds (2 marks); MSQ and NAT lose nothing. */
export function standardScheme() {
  const rules = [];
  for (const marks of [1, 2]) {
    rules.push({ type: 'MCQ' as const, marks, negativeMarks: marks / 3, partialMarking: false });
  }
  for (const type of ['MSQ', 'NAT'] as const) {
    for (const marks of [1, 2])
      rules.push({ type, marks, negativeMarks: 0, partialMarking: false });
  }
  return { rules };
}
