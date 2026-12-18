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
  /** Inline SVG diagram. The markup travels with the block, so it needs no asset and loads offline. */
  z.looseObject({
    type: z.literal('svg'),
    value: z.string().min(1).max(20_000),
    altText: z.string().min(1).max(160),
    caption: z.string().max(160).optional(),
    width: z.number().int().min(40).max(1600).optional(),
    height: z.number().int().min(40).max(1600).optional(),
  }),
]);
export type Block = z.infer<typeof blockObject>;

function isTableSeparator(line: string): boolean {
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?$/.test(line.trim());
}

function isTableRow(line: string): boolean {
  const l = line.trim();
  return l.includes('|') && !l.startsWith('```');
}

function parseMarkdownTable(lines: string[]): Block {
  const splitRow = (line: string): string[] => {
    let l = line.trim();
    if (l.startsWith('|')) l = l.slice(1);
    if (l.endsWith('|')) l = l.slice(0, -1);
    return l.split('|').map((c) => c.trim());
  };
  const header = splitRow(lines[0] ?? '');
  const rows = lines
    .slice(2)
    .filter((l) => l.trim())
    .map(splitRow);
  return { type: 'table', header, rows };
}

function parseInlineMath(text: string): Block[] {
  const out: Block[] = [];
  const inlinePattern = /(?<!\\)\$([^$\n]+?)(?<!\\)\$/g;
  let lastEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = inlinePattern.exec(text)) !== null) {
    const before = text.slice(lastEnd, match.index);
    if (before) out.push({ type: 'text', text: before });
    const val = match[1]?.trim() ?? '';
    out.push({ type: 'math', value: val, display: false });
    lastEnd = inlinePattern.lastIndex;
  }
  const rest = text.slice(lastEnd);
  if (rest) out.push({ type: 'text', text: rest });
  return out;
}

function parseMathBlocks(text: string): Block[] {
  const out: Block[] = [];
  const dispPattern = /\$\$([\s\S]+?)\$\$/g;
  let lastEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = dispPattern.exec(text)) !== null) {
    const before = text.slice(lastEnd, match.index);
    if (before) out.push(...parseInlineMath(before));
    const val = match[1]?.trim() ?? '';
    out.push({ type: 'math', value: val, display: true });
    lastEnd = dispPattern.lastIndex;
  }
  const rest = text.slice(lastEnd);
  if (rest) out.push(...parseInlineMath(rest));
  return out;
}

/** Parses plain text that may contain markdown tables or LaTeX math ($..$, $$..$$) into structured blocks. */
export function parseTextToBlocks(rawText: string): Block[] {
  if (!rawText) return [];
  if (!rawText.trim()) return [{ type: 'text', text: rawText }];

  const lines = rawText.split('\n');
  const blocks: Block[] = [];
  let currentLines: string[] = [];

  const flush = () => {
    if (currentLines.length > 0) {
      const txt = currentLines.join('\n');
      if (txt) blocks.push(...parseMathBlocks(txt));
      currentLines = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextLine = lines[i + 1];
    if (
      line !== undefined &&
      nextLine !== undefined &&
      isTableRow(line) &&
      isTableSeparator(nextLine)
    ) {
      flush();
      const tableLines: string[] = [line, nextLine];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (rowLine !== undefined && isTableRow(rowLine) && rowLine.trim()) {
          tableLines.push(rowLine);
          i++;
        } else {
          break;
        }
      }
      i--;
      blocks.push(parseMarkdownTable(tableLines));
    } else if (line !== undefined) {
      currentLines.push(line);
    }
  }
  flush();

  const merged: Block[] = [];
  for (const b of blocks) {
    const last = merged[merged.length - 1];
    if (last && last.type === 'text' && b.type === 'text') {
      last.text += b.text;
    } else {
      merged.push(b);
    }
  }
  return merged.length > 0 ? merged : [{ type: 'text', text: rawText }];
}

/** A string or block, normalized into one or more structured blocks. */
const blockOrText = z.union([
  z.string().transform(parseTextToBlocks),
  blockObject.transform((b): Block[] => {
    if (b.type === 'text') {
      return parseTextToBlocks(b.text);
    }
    return [b];
  }),
]);

const blocks = z.union([
  z.string().transform(parseTextToBlocks),
  z
    .array(blockOrText)
    .min(1)
    .transform((arr): Block[] => arr.flat()),
]);

/** One hint or one solution: a string, a single block, or several blocks. */
const richBlocks = z.union([
  blockOrText,
  z
    .array(blockOrText)
    .min(1)
    .transform((arr): Block[] => arr.flat()),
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
    difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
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

/**
 * Hints and the worked solution of one question. They live in a file of their
 * own so editing a hint does not rewrite the question it belongs to.
 */
export const solutionsEntry = z
  .object({
    /** Nudges before the answer, easiest first; each is a string or blocks. */
    hints: z.array(richBlocks).min(1).optional(),
    /** A worked explanation, revealed only after the student submits. */
    solution: richBlocks.optional(),
  })
  .refine(
    (s) => s.hints !== undefined || s.solution !== undefined,
    'give hints, a solution, or both',
  );

/** `editions/<edition>/solutions.json`, keyed by question number. */
export const solutionsFile = z.record(
  z.string().regex(/^\d+$/, 'key by question number, e.g. "7"'),
  solutionsEntry,
);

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
