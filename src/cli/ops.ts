import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  editionId,
  loadContent,
  questionId,
  type Content,
  type Issue,
  type LoadedEdition,
} from '@/content/load';
import { questionsFile, type TopicNode } from '@/content/schema';
import { uploadAssetImage } from '@/cli/uploadthing';

/** The file operations behind the `gate` commands. No printing and no database here. */

const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as unknown;
const writeJson = (file: string, data: unknown) =>
  writeFile(file, `${JSON.stringify(data, null, 2)}\n`);

export const editionFolderName = (paper: string, year: number, session?: string) =>
  `${paper.toUpperCase()}-${year}${
    session
      ? `-${session
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')}`
      : ''
  }`;

/** `CS-2025`, `cs-2025` and `ed_cs_2025` all name the same edition. */
export async function resolveEdition(root: string, ref: string) {
  const dir = path.join(root, 'editions');
  const folders = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) =>
    e.isDirectory(),
  );
  const want = ref.toLowerCase().replace(/^ed_/, '').replaceAll('_', '-');
  const found = folders.find((f) => f.name.toLowerCase() === want);
  if (!found) {
    throw new Error(
      `No edition "${ref}" in ${dir}. Existing: ${folders.map((f) => f.name).join(', ') || '(none)'}`,
    );
  }
  return { folder: found.name, dir: path.join(dir, found.name) };
}

export async function initEdition(root: string, paper: string, year: number, session?: string) {
  const folder = editionFolderName(paper, year, session);
  const dir = path.join(root, 'editions', folder);
  try {
    await readFile(path.join(dir, 'edition.json'));
    throw new Error(`${folder} already exists`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await mkdir(dir, { recursive: true });
  const edition: Record<string, unknown> = { paper: paper.toUpperCase(), year };
  if (session) edition.session = session;
  edition.totalQuestions = 65;
  edition.totalMarks = 100;
  edition.documents = [];
  await writeJson(path.join(dir, 'edition.json'), edition);
  await writeJson(path.join(dir, 'questions.json'), []);
  return { folder, id: editionId(paper.toUpperCase(), year, session), dir };
}

/** Topic ids a question may use, from the syllabus files. */
export async function listTopics(root: string, paper?: string) {
  const content = await loadContent(root);
  const rows: {
    paper: string;
    subject: string;
    subjectName: string;
    id: string;
    name: string;
    depth: number;
    version: string;
  }[] = [];
  for (const s of content.syllabi) {
    if (paper && s.paper !== paper.toUpperCase()) continue;
    const walk = (nodes: TopicNode[], subject: { id: string; name: string }, depth: number) => {
      for (const n of nodes) {
        rows.push({
          paper: s.paper,
          subject: subject.id,
          subjectName: subject.name,
          id: n.id,
          name: n.name,
          depth,
          version: s.id,
        });
        walk(n.subtopics ?? [], subject, depth + 1);
      }
    };
    for (const section of s.sections)
      for (const subject of section.subjects) walk(subject.topics, subject, 0);
  }
  return rows;
}

export interface EditionStatus {
  folder: string;
  id: string;
  questions: number;
  expected: number;
  missing: number[];
  byType: Record<string, number>;
  marks: number;
  expectedMarks: number;
  errors: number;
  warnings: number;
}

export async function editionStatus(
  root: string,
): Promise<{ editions: EditionStatus[]; issues: Issue[] }> {
  const content = await loadContent(root);
  const editions = content.editions.map((e) => {
    const numbers = new Set(e.questions.map((q) => q.n));
    const missing: number[] = [];
    for (let n = 1; n <= e.file.totalQuestions; n++) if (!numbers.has(n)) missing.push(n);
    const byType: Record<string, number> = {};
    for (const q of e.questions) byType[q.type] = (byType[q.type] ?? 0) + 1;
    const mine = content.issues.filter((i) => i.where.startsWith(`editions/${e.folder}`));
    return {
      folder: e.folder,
      id: e.id,
      questions: e.questions.length,
      expected: e.file.totalQuestions,
      missing,
      byType,
      marks: e.questions.reduce((s, q) => s + q.marks, 0),
      expectedMarks: e.file.totalMarks,
      errors: mine.filter((i) => i.level === 'error').length,
      warnings: mine.filter((i) => i.level === 'warning').length,
    };
  });
  return { editions, issues: content.issues };
}

/**
 * Adds questions (a list or one object) to an edition's questions.json. A
 * number that already exists is refused unless `replace`. The file is put
 * back as it was if the edition would then have errors.
 */
export async function addQuestions(
  root: string,
  ref: string,
  input: unknown,
  options: { replace?: boolean } = {},
) {
  const { folder, dir } = await resolveEdition(root, ref);
  const file = path.join(dir, 'questions.json');
  const existing = (await readJson(file).catch(() => [])) as { n: number }[];
  const incoming = (Array.isArray(input) ? input : [input]) as { n: number }[];

  const parsed = questionsFile.safeParse(incoming);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const index = typeof issue.path[0] === 'number' ? incoming[issue.path[0]] : undefined;
    throw new Error(
      `Question ${index?.n ?? '?'}: ${issue.path.slice(1).join('.') || '(root)'}: ${issue.message}`,
    );
  }

  const taken = new Set(existing.map((q) => q.n));
  const clash = incoming.filter((q) => taken.has(q.n)).map((q) => q.n);
  if (clash.length > 0 && !options.replace) {
    throw new Error(`Already there: ${clash.join(', ')}. Use --replace to overwrite.`);
  }
  const incomingNumbers = new Set(incoming.map((q) => q.n));
  if (incomingNumbers.size !== incoming.length)
    throw new Error('The same question number appears twice in the input');

  const merged = [...existing.filter((q) => !incomingNumbers.has(q.n)), ...incoming].sort(
    (a, b) => a.n - b.n,
  );
  await writeJson(file, merged);

  const content = await loadContent(root);
  const errors = content.issues.filter((i) => i.level === 'error' && i.where.includes(folder));
  if (errors.length > 0) {
    await writeJson(file, existing); // put it back
    throw new Error(
      `Not added, the edition would have errors:\n${errors.map((e) => `  ${e.where}: ${e.message}`).join('\n')}`,
    );
  }
  const warnings = content.issues.filter((i) => i.level === 'warning' && i.where.includes(folder));
  return { folder, added: incoming.length, replaced: clash.length, total: merged.length, warnings };
}

export async function removeQuestions(root: string, ref: string, numbers: number[]) {
  const { dir } = await resolveEdition(root, ref);
  const file = path.join(dir, 'questions.json');
  const existing = (await readJson(file)) as { n: number }[];
  const kept = existing.filter((q) => !numbers.includes(q.n));
  await writeJson(file, kept);
  return { removed: existing.length - kept.length, total: kept.length };
}

type Block = { type: string; [key: string]: unknown };

function blockText(b: Block): string {
  switch (b.type) {
    case 'math':
      return b.display ? `\n    $$ ${b.value} $$\n` : `$${b.value}$`;
    case 'code':
      return `\n${String(b.value)
        .split('\n')
        .map((l) => `    | ${l}`)
        .join('\n')}\n`;
    case 'pseudocode':
      return `\n${String(b.value)
        .split('\n')
        .map((l) => `    ~ ${l}`)
        .join('\n')}\n`;
    case 'table':
      return `\n    [table ${(b.header as string[]).join(' | ')} / ${(b.rows as string[][]).length} rows]\n`;
    case 'image':
      return `[image ${b.assetId}]`;
    case 'svg':
      return `[diagram ${String(b.altText ?? b.caption ?? '')}]`;
    default:
      return String(b.text);
  }
}
const joinBlocks = (blocks: Block[]) =>
  blocks
    .map(blockText)
    .join(' ')
    .replace(/ ?\n ?/g, '\n')
    .trim();

/** A question as plain text, for checking it against the paper. */
export function describeQuestion(e: LoadedEdition, n: number): string {
  const q = e.questions.find((x) => x.n === n);
  if (!q) throw new Error(`No question ${n} in ${e.folder}`);
  const lines = [
    `${questionId(e.id, q.n)}  ${q.type}  ${q.marks} mark${q.marks === 1 ? '' : 's'}${q.page ? `  (p.${q.page})` : ''}`,
  ];
  lines.push(joinBlocks(q.content as Block[]));
  for (const o of q.options ?? []) lines.push(`  (${o.label}) ${joinBlocks(o.content as Block[])}`);
  const a = q.answer;
  lines.push(
    `  answer: ${
      a.options ? a.options.join(', ') : a.exact !== undefined ? a.exact : `${a.min} to ${a.max}`
    }${a.unit ? ` ${a.unit}` : ''}`,
  );
  lines.push(`  topics: ${q.topics.join(', ')}`);
  return lines.join('\n');
}

export async function showQuestions(root: string, ref: string, numbers: number[]) {
  const content: Content = await loadContent(root);
  const { folder } = await resolveEdition(root, ref);
  const e = content.editions.find((x) => x.folder === folder);
  if (!e) throw new Error(`${folder} could not be read: run "gate validate"`);
  const list = numbers.length > 0 ? numbers : e.questions.map((q) => q.n);
  return list.map((n) => describeQuestion(e, n));
}

export interface AddAssetOptions {
  width?: number;
  height?: number;
  altText?: string;
  upload?: boolean;
}

/** Copies an image into the API's public folder, optionally uploads to UploadThing, and lists it in assets.json. */
export async function addAsset(
  root: string,
  publicDir: string,
  id: string,
  file: string,
  info: AddAssetOptions = {},
) {
  const ext = path.extname(file) || '.png';
  const name = `${id}${ext}`;
  await mkdir(path.join(publicDir, 'images'), { recursive: true });
  await copyFile(file, path.join(publicDir, 'images', name));

  let url = `/static/images/${name}`;
  const shouldUpload =
    info.upload !== false &&
    process.env.NODE_ENV !== 'test' &&
    Boolean(process.env.UPLOADTHING_TOKEN?.replace(/^['"]|['"]$/g, '').trim());

  if (shouldUpload) {
    try {
      const uploaded = await uploadAssetImage(file, name);
      url = uploaded.ufsUrl || uploaded.url;
    } catch (err) {
      console.error(
        `Warning: UploadThing upload failed (${err instanceof Error ? err.message : err}), falling back to local static URL.`,
      );
    }
  }

  const restInfo = { width: info.width, height: info.height, altText: info.altText };
  const assetsPath = path.join(root, 'assets.json');
  const assets = (await readJson(assetsPath).catch(() => [])) as { id: string }[];
  const entry = { id, url, ...restInfo };
  await writeJson(
    assetsPath,
    [...assets.filter((a) => a.id !== id), entry].sort((a, b) => a.id.localeCompare(b.id)),
  );
  return entry;
}

export interface QuestionSearchResult {
  id: string;
  folder: string;
  paper: string;
  year: number;
  n: number;
  type: string;
  marks: number;
  topics: string[];
  page?: number;
  preview: string;
  answer: string;
}

export interface FindQuestionsOptions {
  edition?: string;
  paper?: string;
  year?: number;
  topic?: string;
  type?: string;
  marks?: number;
  limit?: number;
}

/** Search questions across editions with optional filters. */
export async function findQuestions(
  root: string,
  query?: string,
  options: FindQuestionsOptions = {},
): Promise<QuestionSearchResult[]> {
  const content = await loadContent(root);
  const qLower = query?.trim().toLowerCase();
  const results: QuestionSearchResult[] = [];
  const limit = options.limit ?? 20;

  for (const ed of content.editions) {
    if (options.paper && ed.paper !== options.paper.toUpperCase()) continue;
    if (options.year && ed.file.year !== options.year) continue;
    if (
      options.edition &&
      ed.folder.toLowerCase() !== options.edition.toLowerCase() &&
      ed.id.toLowerCase() !== options.edition.toLowerCase()
    ) {
      continue;
    }

    for (const q of ed.questions) {
      if (options.type && q.type.toUpperCase() !== options.type.toUpperCase()) continue;
      if (options.marks && q.marks !== options.marks) continue;
      if (options.topic && !q.topics.some((t) => t.toLowerCase().includes(options.topic!.toLowerCase()))) {
        continue;
      }

      const text = joinBlocks(q.content as Block[]);
      let optionsText = '';
      if (q.options) {
        optionsText = q.options.map((opt) => joinBlocks(opt.content as Block[])).join(' ');
      }

      const fullText = `${text} ${optionsText}`.toLowerCase();
      if (qLower && !fullText.includes(qLower)) continue;

      const a = q.answer;
      const ansStr = a.options
        ? a.options.join(', ')
        : a.exact !== undefined
          ? String(a.exact)
          : `${a.min} to ${a.max}`;

      results.push({
        id: questionId(ed.id, q.n),
        folder: ed.folder,
        paper: ed.paper,
        year: ed.file.year,
        n: q.n,
        type: q.type,
        marks: q.marks,
        topics: q.topics,
        page: q.page,
        preview: text.length > 120 ? `${text.slice(0, 117)}...` : text,
        answer: ansStr,
      });

      if (results.length >= limit) return results;
    }
  }

  return results;
}

export interface EditionOverview {
  folder: string;
  id: string;
  paper: string;
  paperName: string;
  year: number;
  session?: string;
  totalQuestions: number;
  expectedQuestions: number;
  totalMarks: number;
  expectedMarks: number;
  isComplete: boolean;
}

/** Lists all editions with overview information. */
export async function listEditions(root: string): Promise<EditionOverview[]> {
  const content = await loadContent(root);
  const paperNames = new Map(content.papers.map((p) => [p.code, p.name]));

  return content.editions.map((e) => {
    const qCount = e.questions.length;
    const marks = e.questions.reduce((sum, q) => sum + q.marks, 0);
    return {
      folder: e.folder,
      id: e.id,
      paper: e.paper,
      paperName: paperNames.get(e.paper) ?? e.paper,
      year: e.file.year,
      session: e.file.session,
      totalQuestions: qCount,
      expectedQuestions: e.file.totalQuestions,
      totalMarks: marks,
      expectedMarks: e.file.totalMarks,
      isComplete: qCount === e.file.totalQuestions && marks === e.file.totalMarks,
    };
  });
}

export interface DetailedAsset {
  id: string;
  url: string;
  width?: number;
  height?: number;
  altText?: string;
  isCloudUrl: boolean;
  fileExists: boolean;
  fileSize?: number;
  usedInQuestions: string[];
}

/** Lists all assets with disk status and question usage references. */
export async function listAssetsDetailed(
  root: string,
  publicDir: string,
  options: { missingOnly?: boolean; unusedOnly?: boolean } = {},
): Promise<DetailedAsset[]> {
  const content = await loadContent(root);
  const { stat } = await import('node:fs/promises');

  // Map asset usage in questions
  const usageMap = new Map<string, string[]>();
  for (const ed of content.editions) {
    for (const q of ed.questions) {
      const qRef = `${ed.folder}#Q${q.n}`;
      const scanBlocks = (blocks: unknown[]) => {
        if (!Array.isArray(blocks)) return;
        for (const b of blocks) {
          if (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'image') {
            const assetId = (b as Record<string, unknown>).assetId;
            if (typeof assetId === 'string') {
              const list = usageMap.get(assetId) ?? [];
              if (!list.includes(qRef)) list.push(qRef);
              usageMap.set(assetId, list);
            }
          }
        }
      };

      scanBlocks(q.content as unknown[]);
      if (q.options) {
        for (const opt of q.options) scanBlocks(opt.content as unknown[]);
      }
    }
  }

  const results: DetailedAsset[] = [];
  for (const a of content.assets) {
    const isCloudUrl = a.url.startsWith('https://') || a.url.startsWith('http://');
    const filename = path.basename(new URL(a.url, 'http://dummy.local').pathname);
    const localFile = path.join(publicDir, 'images', filename);

    let fileExists: boolean;
    let fileSize: number | undefined;
    try {
      const s = await stat(localFile);
      fileExists = true;
      fileSize = s.size;
    } catch {
      fileExists = false;
    }

    const usedInQuestions = usageMap.get(a.id) ?? [];

    if (options.missingOnly && fileExists) continue;
    if (options.unusedOnly && usedInQuestions.length > 0) continue;

    results.push({
      id: a.id,
      url: a.url,
      width: a.width,
      height: a.height,
      altText: a.altText,
      isCloudUrl,
      fileExists,
      fileSize,
      usedInQuestions,
    });
  }

  return results;
}
