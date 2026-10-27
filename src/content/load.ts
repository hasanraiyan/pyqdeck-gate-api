import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  assetsFile,
  editionFile,
  papersFile,
  questionsFile,
  solutionsFile,
  standardScheme,
  syllabusFile,
  type Block,
  type EditionFile,
  type QuestionInput,
  type SyllabusFile,
  type TopicNode,
} from '@/content/schema';

export interface Issue {
  level: 'error' | 'warning';
  where: string;
  message: string;
}

/** One entry of `solutions.json`, by question number. */
export interface LoadedSolution {
  n: number;
  hints: Block[][];
  solution: Block[] | null;
}

export interface LoadedEdition {
  /** Folder name, for messages. */
  folder: string;
  id: string;
  paper: string;
  file: EditionFile;
  scheme: ReturnType<typeof standardScheme>;
  questions: QuestionInput[];
  solutions: LoadedSolution[];
}

export interface Content {
  papers: { code: string; name: string }[];
  syllabi: SyllabusFile[];
  editions: LoadedEdition[];
  assets: z.infer<typeof assetsFile>;
  issues: Issue[];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "Set 1" becomes "set_1": ids stay lowercase letters, digits and _. */
const sessionSlug = (session: string, separator: string) =>
  session
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(new RegExp(`^${separator}|${separator}$`, 'g'), '');

export const editionId = (paper: string, year: number, session?: string) =>
  `ed_${paper.toLowerCase()}_${year}${session ? `_${sessionSlug(session, '_')}` : ''}`;

export const questionId = (edition: string, n: number) => `q_${edition.slice(3)}_${pad(n)}`;

/** Content that was saved with the wrong encoding shows up as the replacement character. */
const BROKEN = String.fromCharCode(0xfffd);

async function readJson(file: string, issues?: Issue[]): Promise<unknown> {
  const text = await readFile(file, 'utf8');
  if (issues && text.includes(BROKEN)) {
    const line = text.slice(0, text.indexOf(BROKEN)).split(String.fromCharCode(10)).length;
    issues.push({
      level: 'error',
      where: `${path.basename(path.dirname(file))}/${path.basename(file)} line ${line}`,
      message:
        'contains a broken character (a letter or quote lost its encoding). Retype it as UTF-8.',
    });
  }
  return JSON.parse(text);
}

async function exists(file: string) {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

function parse<T extends z.ZodType>(schema: T, data: unknown, where: string, issues: Issue[]) {
  const result = schema.safeParse(data);
  if (result.success) return result.data as z.infer<T>;
  for (const i of result.error.issues) {
    issues.push({
      level: 'error',
      where: `${where} > ${i.path.join('.') || '(root)'}`,
      message: i.message,
    });
  }
  return undefined;
}

async function readFiles(dir: string, issues: Issue[]) {
  const out: { file: string; data: unknown }[] = [];
  const walk = async (d: string) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.json')) {
        try {
          out.push({ file: full, data: await readJson(full, issues) });
        } catch (err) {
          issues.push({
            level: 'error',
            where: full,
            message: `not valid JSON: ${(err as Error).message}`,
          });
        }
      }
    }
  };
  await walk(dir);
  return out;
}

/** Reads and checks a content folder. Nothing touches the database here. */
export async function loadContent(root: string): Promise<Content> {
  const issues: Issue[] = [];
  const rel = (f: string) => path.relative(root, f).replaceAll('\\', '/');

  const papersPath = path.join(root, 'papers.json');
  const papers = (await exists(papersPath))
    ? (parse(papersFile, await readJson(papersPath, issues), 'papers.json', issues) ?? [])
    : [];

  const assetsPath = path.join(root, 'assets.json');
  const assets = (await exists(assetsPath))
    ? (parse(assetsFile, await readJson(assetsPath, issues), 'assets.json', issues) ?? [])
    : [];

  const syllabi: SyllabusFile[] = [];
  const syllabusDir = path.join(root, 'syllabus');
  try {
    for (const { file, data } of await readFiles(syllabusDir, issues)) {
      const s = parse(syllabusFile, data, rel(file), issues);
      if (s) syllabi.push(s);
    }
  } catch {
    // No syllabus folder: fine when only editions are imported.
  }

  const editions: LoadedEdition[] = [];
  const editionsDir = path.join(root, 'editions');
  let folders: string[] = [];
  try {
    folders = (await readdir(editionsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    // No editions folder.
  }
  for (const folder of folders.sort()) {
    const editionPath = path.join(editionsDir, folder, 'edition.json');
    const questionsPath = path.join(editionsDir, folder, 'questions.json');
    const solutionsPath = path.join(editionsDir, folder, 'solutions.json');
    if (!(await exists(editionPath))) {
      issues.push({
        level: 'error',
        where: `editions/${folder}`,
        message: 'edition.json is missing',
      });
      continue;
    }
    const file = parse(
      editionFile,
      await readJson(editionPath, issues),
      `editions/${folder}/edition.json`,
      issues,
    );
    const questions = (await exists(questionsPath))
      ? parse(
          questionsFile,
          await readJson(questionsPath, issues),
          `editions/${folder}/questions.json`,
          issues,
        )
      : [];
    const solutions = (await exists(solutionsPath))
      ? parse(
          solutionsFile,
          await readJson(solutionsPath, issues),
          `editions/${folder}/solutions.json`,
          issues,
        )
      : {};
    if (!file || !questions || !solutions) continue;
    editions.push({
      folder,
      id: editionId(file.paper, file.year, file.session),
      paper: file.paper,
      file,
      scheme: file.markingScheme
        ? { rules: file.markingScheme.rules.map((r) => ({ ...r })) }
        : standardScheme(),
      questions,
      solutions: Object.entries(solutions).map(([n, s]) => ({
        n: Number(n),
        hints: s.hints ?? [],
        solution: s.solution ?? null,
      })),
    });
  }

  check({ papers, syllabi, editions, assets, issues });
  return { papers, syllabi, editions, assets, issues };
}

function topicIds(nodes: TopicNode[]): string[] {
  return nodes.flatMap((n) => [n.id, ...topicIds(n.subtopics ?? [])]);
}

function imageIds(blocks: Block[]) {
  return blocks.filter((b) => b.type === 'image').map((b) => (b as { assetId: string }).assetId);
}

/** Cross-file rules: everything an import must be able to rely on. */
function check(c: Omit<Content, 'issues'> & { issues: Issue[] }) {
  const { issues } = c;
  const err = (where: string, message: string) => issues.push({ level: 'error', where, message });
  const warn = (where: string, message: string) =>
    issues.push({ level: 'warning', where, message });

  const paperCodes = new Set(c.papers.map((p) => p.code));
  const topicsByPaper = new Map<string, Set<string>>();
  for (const s of c.syllabi) {
    if (!paperCodes.has(s.paper)) err(`syllabus ${s.id}`, `paper ${s.paper} is not in papers.json`);
    const set = topicsByPaper.get(s.paper) ?? new Set<string>();
    for (const section of s.sections)
      for (const subject of section.subjects) topicIds(subject.topics).forEach((t) => set.add(t));
    topicsByPaper.set(s.paper, set);
  }
  const seenVersions = new Set<string>();
  for (const s of c.syllabi) {
    if (seenVersions.has(s.id)) err(`syllabus ${s.id}`, 'two files use this version id');
    seenVersions.add(s.id);
    if (s.fromYear > s.toYear) err(`syllabus ${s.id}`, 'fromYear is after toYear');
  }

  const assetIds = new Set(c.assets.map((a) => a.id));
  const seenEditions = new Set<string>();

  const checkBlocks = (where: string, list: Block[]) => {
    for (const b of list) {
      if (b.type === 'text') {
        if (b.text.includes('```')) {
          err(
            where,
            'text block contains markdown code fences (```). Use an explicit code block ({ type: "code", language, value }) instead.',
          );
        }
        if (/<\/?(u|br|table|tr|td|th|div|span)[ >/]/i.test(b.text)) {
          err(
            where,
            'text block contains raw HTML tags (e.g. <u>, <br>). Use explicit code/table blocks or markdown bold instead.',
          );
        }
        if (/\\\\(dots|{|})/.test(b.text)) {
          err(
            where,
            'text block contains double-escaped LaTeX (\\\\dots or \\\\{). Use single backslash in LaTeX.',
          );
        }
      } else if (b.type === 'math') {
        if (/\\\\(dots|{|})/.test(b.value)) {
          err(
            where,
            'math block contains double-escaped LaTeX (\\\\dots or \\\\{). Use single backslash in LaTeX.',
          );
        }
      } else if (b.type === 'svg') {
        const markup = b.value.trim();
        if (!/^<svg[\s>]/i.test(markup) || !/<\/svg>\s*$/i.test(markup)) {
          err(where, 'svg block must contain one <svg>...</svg> element');
        }
        if (/<!\s*(doctype|entity)|<\?xml/i.test(markup)) {
          err(where, 'svg block must not contain a DOCTYPE, ENTITY or XML declaration');
        }
        if (/<\s*(script|foreignObject|iframe|object|embed|style)\b/i.test(markup)) {
          err(
            where,
            'svg block must not contain <script>, <foreignObject>, <iframe>, <object>, <embed> or <style>',
          );
        }
        if (/\son[a-z]+\s*=/i.test(markup)) {
          err(where, 'svg block must not use event-handler attributes (onclick, onload, ...)');
        }
        if (/\b(?:xlink:)?href\s*=\s*(?:"(?!#)|'(?!#)|[^"'#\s>])/i.test(markup)) {
          err(
            where,
            'svg block must not link outside itself; only href="#id" references are allowed',
          );
        }
        if (/javascript\s*:|url\s*\(|@import/i.test(markup)) {
          err(where, 'svg block must not contain javascript:, url(...) or @import');
        }
        if ((b.width === undefined) !== (b.height === undefined)) {
          warn(where, 'svg block should give width and height together, or neither');
        }
        if (!/viewBox\s*=/i.test(markup) && b.width === undefined) {
          warn(where, 'svg block has no viewBox and no size, so the app assumes a 16:10 shape');
        }
      }
    }
    for (const a of imageIds(list)) {
      if (!assetIds.has(a))
        warn(where, `image "${a}" is not in assets.json (fine if it is already in the database)`);
    }
  };

  for (const e of c.editions) {
    const at = `editions/${e.folder}`;
    if (!paperCodes.has(e.paper)) err(at, `paper ${e.paper} is not in papers.json`);
    if (seenEditions.has(e.id)) err(at, `another folder is the same edition (${e.id})`);
    seenEditions.add(e.id);
    const known = topicsByPaper.get(e.paper) ?? new Set<string>();
    const seenNumbers = new Set<number>();

    for (const q of e.questions) {
      const where = `${at} > Q${q.n}`;
      if (seenNumbers.has(q.n)) err(where, 'question number used twice');
      seenNumbers.add(q.n);

      if (!e.scheme.rules.some((r) => r.type === q.type && r.marks === q.marks)) {
        err(where, `the marking scheme has no rule for ${q.type} of ${q.marks} marks`);
      }
      for (const t of q.topics) {
        if (!known.has(t)) err(where, `topic "${t}" is not in any ${e.paper} syllabus file`);
      }

      const labels = (q.options ?? []).map((o) => o.label);
      if (q.type === 'NAT') {
        if (labels.length > 0) err(where, 'a NAT question has no options');
        const a = q.answer;
        if (a.options) {
          err(where, 'a NAT answer is a number or { min, max }');
        } else {
          const range = a.min !== undefined && a.max !== undefined;
          if (a.exact === undefined && !range) err(where, 'give exact, or both min and max');
          if (range && a.min! > a.max!) err(where, 'answer min is more than max');
        }
      } else {
        if (labels.length < 2) err(where, `${q.type} needs at least two options`);
        if (new Set(labels).size !== labels.length) err(where, 'an option label is used twice');
        if (!q.answer.options) {
          err(where, `a ${q.type} answer is option labels like "A" or ["A","C"]`);
        } else {
          for (const o of q.answer.options)
            if (!labels.includes(o)) err(where, `answer ${o} is not one of the options`);
          if (q.type === 'MCQ' && q.answer.options.length !== 1)
            err(where, 'an MCQ has exactly one correct option');
        }
      }

      checkBlocks(where, [
        ...(Array.isArray(q.content) ? q.content : []),
        ...(q.options ?? []).flatMap((o) => (Array.isArray(o.content) ? o.content : [])),
      ]);
    }

    const seenSolutionNumbers = new Set<number>();
    for (const s of e.solutions) {
      if (seenSolutionNumbers.has(s.n)) err(`${at} > solutions.json`, `Q${s.n} is given twice`);
      seenSolutionNumbers.add(s.n);
      if (!seenNumbers.has(s.n)) {
        err(`${at} > solutions.json`, `Q${s.n} is not in questions.json`);
      }
      checkBlocks(`${at} > Q${s.n}`, [...s.hints.flat(), ...(s.solution ?? [])]);
    }

    if (e.questions.length > 0 && e.questions.length !== e.file.totalQuestions) {
      warn(at, `${e.questions.length} questions, but totalQuestions is ${e.file.totalQuestions}`);
    }
    const marks = e.questions.reduce((sum, q) => sum + q.marks, 0);
    if (e.questions.length === e.file.totalQuestions && marks !== e.file.totalMarks) {
      warn(at, `the marks add up to ${marks}, but totalMarks is ${e.file.totalMarks}`);
    }
  }
}
