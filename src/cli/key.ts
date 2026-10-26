import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pdfText } from '@/cli/pdf';

export interface KeyEntry {
  type: 'MCQ' | 'MSQ' | 'NAT';
  section: string;
  key: string;
  marks: number;
  note?: string;
}

export interface ParseKeyOptions {
  out?: string;
  sectionSplit?: boolean;
}

const TYPES = new Set(['MCQ', 'MSQ', 'NAT']);
const IGNORE_PREFIXES = [
  'gate 20',
  'page ',
  'answer key',
  'final answer key',
  'computer science',
  'data science',
  'biomedical engineering',
  'instrumentation engineering',
  '*mta',
  '* mta',
];

const HEADER_WORDS = new Set([
  'q.',
  'no.',
  'q.no.',
  'session',
  'question',
  'type',
  'section',
  'key/range',
  'marks',
]);

/**
 * Extracts lines from either a PDF file path or a pre-extracted JSON file.
 */
export async function extractTextLines(sourcePath: string): Promise<string[]> {
  const ext = path.extname(sourcePath).toLowerCase();
  let pages: { page: number; text: string }[] = [];

  if (ext === '.pdf') {
    pages = await pdfText(sourcePath);
  } else {
    const raw = await readFile(sourcePath, 'utf8');
    // If the file starts with pnpm output or BOM, find the first '[' or '{'
    const trimmed = raw.trimStart();
    const jsonStart = trimmed.indexOf('[');
    const content = jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed;
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) {
      pages = parsed;
    } else if (typeof parsed === 'object' && parsed !== null) {
      // Could be already parsed key
      throw new Error(`File ${sourcePath} appears to be an already parsed key JSON, not raw text.`);
    }
  }

  const lines: string[] = [];
  for (const p of pages) {
    if (!p.text) continue;
    for (const l of p.text.split('\n')) {
      const trimmed = l.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (IGNORE_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue;
      if (HEADER_WORDS.has(lower)) continue;
      lines.push(trimmed);
    }
  }
  return lines;
}

/**
 * Parses GATE answer key text words into structured Q1..N entries.
 */
export function parseKeyWords(
  words: string[],
  options: { sectionSplit?: boolean } = {},
): Record<number, KeyEntry> {
  const filteredWords = words.filter((w) => !HEADER_WORDS.has(w.toLowerCase()));
  const rows: {
    n: number;
    session: string;
    qtype: 'MCQ' | 'MSQ' | 'NAT';
    section: string;
    rawKey: string;
    mark: number;
  }[] = [];

  let i = 0;
  let expected = 1;
  let hasSplitRestarted = false;

  while (i < filteredWords.length) {
    const w = filteredWords[i];

    // Check if question numbering restarted at 1 for technical section
    if (
      options.sectionSplit &&
      !hasSplitRestarted &&
      expected > 10 &&
      w === '1' &&
      i + 3 < filteredWords.length &&
      /^\d+$/.test(filteredWords[i + 1] ?? '') &&
      TYPES.has(filteredWords[i + 2] ?? '')
    ) {
      hasSplitRestarted = true;
      expected = 1;
    }

    if (
      w === String(expected) &&
      i + 3 < filteredWords.length &&
      /^\d+$/.test(filteredWords[i + 1] ?? '') &&
      TYPES.has(filteredWords[i + 2] ?? '')
    ) {
      const qNum = expected;
      const session = filteredWords[i + 1]!;
      const qtype = filteredWords[i + 2]! as 'MCQ' | 'MSQ' | 'NAT';
      const section = filteredWords[i + 3]!;
      let j = i + 4;
      const keyTokens: string[] = [];

      while (j < filteredWords.length) {
        const token = filteredWords[j]!;
        const nextToken = filteredWords[j + 1];
        if (
          (token === '1' || token === '2') &&
          (nextToken === undefined ||
            nextToken === String(qNum + 1) ||
            nextToken === 'MTA' ||
            nextToken === '1' && options.sectionSplit && qNum === 10)
        ) {
          break;
        }
        keyTokens.push(token);
        j++;
      }

      const mark = Number(filteredWords[j] ?? 1);
      const effectiveQNum = hasSplitRestarted ? qNum + 10 : qNum;
      rows.push({
        n: effectiveQNum,
        session,
        qtype,
        section,
        rawKey: keyTokens.join(' '),
        mark: Number.isNaN(mark) ? 1 : mark,
      });

      expected++;
      i = j + 1;
    } else {
      i++;
    }
  }

  const result: Record<number, KeyEntry> = {};
  for (const row of rows) {
    let answer = row.rawKey.trim();
    let note: string | undefined;

    // Handle "A or C", "12 to 14 OR 18 to 20"
    const alternatives = answer.split(/\s+or\s+/i);
    if (alternatives.length > 1) {
      note = answer;
      answer = alternatives[0]!.trim();
    }

    if (row.qtype !== 'NAT') {
      answer = answer.replace(/,/g, ';').replace(/\s+/g, '');
    }

    const entry: KeyEntry = {
      type: row.qtype,
      section: row.section,
      key: answer,
      marks: row.mark,
    };
    if (note) entry.note = note;
    result[row.n] = entry;
  }

  return result;
}

/**
 * Parses an official answer key PDF or text JSON file into work/key.json format.
 */
export async function parseAnswerKey(sourcePath: string, options: ParseKeyOptions = {}) {
  const lines = await extractTextLines(sourcePath);
  const words = lines.join(' ').split(/\s+/).filter(Boolean);
  let key = parseKeyWords(words, options);

  // If we got only 10 questions and sectionSplit wasn't set, try with sectionSplit
  if (Object.keys(key).length === 10 && !options.sectionSplit) {
    const splitKey = parseKeyWords(words, { ...options, sectionSplit: true });
    if (Object.keys(splitKey).length > 10) {
      key = splitKey;
    }
  }

  const numbers = Object.keys(key)
    .map(Number)
    .sort((a, b) => a - b);
  const byType: Record<string, number> = {};
  let totalMarks = 0;
  for (const v of Object.values(key)) {
    byType[v.type] = (byType[v.type] ?? 0) + 1;
    totalMarks += v.marks;
  }

  const summary = {
    questions: numbers.length,
    byType,
    totalMarks,
    min: numbers[0] ?? 0,
    max: numbers[numbers.length - 1] ?? 0,
  };

  if (options.out) {
    await writeFile(options.out, JSON.stringify(key, null, 2), 'utf8');
  }

  return { key, summary };
}

export interface QuestionDraft {
  n: number;
  content: unknown;
  options?: Record<string, unknown> | unknown[];
  topics: string[];
  page?: number;
  [extra: string]: unknown;
}

/**
 * Takes draft questions (n, content, options, topics, page) and fills type, marks, answer from key.json.
 */
export function fillQuestionsFromKey(
  key: Record<number | string, KeyEntry>,
  drafts: QuestionDraft[],
): Record<string, unknown>[] {
  const ORDER = ['n', 'type', 'marks', 'content', 'options', 'topics', 'answer', 'page'];
  const filled: Record<string, unknown>[] = [];

  for (const draft of drafts) {
    const k = key[draft.n] ?? key[String(draft.n)];
    if (!k) {
      throw new Error(`Question ${draft.n}: not found in the answer key.`);
    }

    const out: Record<string, unknown> = {
      ...draft,
      type: k.type,
      marks: k.marks,
    };

    const rawKey = k.key.trim();
    if (k.type === 'NAT') {
      if (draft.options && Object.keys(draft.options).length > 0) {
        throw new Error(`Question ${draft.n}: the key says NAT, so it must not have options.`);
      }
      delete out.options;

      if (rawKey.includes(' to ') || rawKey.includes(' : ')) {
        const delimiter = rawKey.includes(' to ') ? ' to ' : ' : ';
        const parts = rawKey.split(delimiter).map((x) => Number(x.trim()));
        const lo = parts[0];
        const hi = parts[1];
        if (lo === undefined || hi === undefined || Number.isNaN(lo) || Number.isNaN(hi)) {
          throw new Error(
            `Question ${draft.n}: cannot parse NAT range "${rawKey}". Expected "<min> to <max>".`,
          );
        }
        const toNum = (v: number) => (Number.isInteger(v) ? v : v);
        out.answer = lo === hi ? toNum(lo) : { min: toNum(lo), max: toNum(hi) };
      } else {
        const single = Number(rawKey);
        if (!Number.isNaN(single)) {
          out.answer = Number.isInteger(single) ? single : single;
        } else if (rawKey === 'MTA') {
          // Marks to all placeholder
          out.answer = { min: 0, max: 0 };
        } else {
          throw new Error(
            `Question ${draft.n}: NAT key is neither a range nor a number: "${rawKey}".`,
          );
        }
      }
    } else {
      // MCQ or MSQ
      if (!draft.options || Object.keys(draft.options).length === 0) {
        throw new Error(`Question ${draft.n}: the key says ${k.type}, so options are required.`);
      }
      const labels = rawKey.split(';').map((s) => s.trim().toUpperCase());
      if (k.type === 'MCQ') {
        if (labels.length !== 1 || !labels[0]) {
          throw new Error(
            `Question ${draft.n}: MCQ has invalid single answer in key: "${rawKey}".`,
          );
        }
        out.answer = labels[0];
      } else {
        // MSQ
        out.answer = labels;
      }
    }

    // Reorder keys cleanly
    const reordered: Record<string, unknown> = {};
    for (const field of ORDER) {
      if (field in out) reordered[field] = out[field];
    }
    for (const [kExtra, vExtra] of Object.entries(out)) {
      if (!ORDER.includes(kExtra)) reordered[kExtra] = vExtra;
    }
    filled.push(reordered);
  }

  return filled;
}
