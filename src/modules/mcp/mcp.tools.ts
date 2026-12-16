import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { AppError } from '@/common/errors/app-error';
import type { QuestionFilter } from '@/modules/content/content.repository';
import type { ContentService } from '@/modules/content/content.service';
import type { SearchService } from '@/modules/search/search.service';

/** A tool answer stays under this many characters; the page shrinks instead of being cut. */
export const CHARACTER_LIMIT = 25_000;
const MAX_IDS = 50;
const MAX_LIMIT = 50;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
};

const json = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});

/** Sizes `n` can be cut to so that the next page still starts on a page boundary. */
const divisorsDesc = (n: number) =>
  Array.from({ length: n }, (_, i) => n - i).filter((d) => n % d === 0);

/**
 * A page of `items` as a tool answer, with the fields a model needs to ask for the next one:
 * `total`, `count`, `has_more` and `next_page`. An answer that would be too long drops items from
 * the end (never text from inside one) and then `next_limit` is the smaller page size to continue
 * with, so no item is skipped.
 */
export function page(
  key: string,
  items: unknown[],
  meta: { page: number; limit: number; total: number },
  extra: Record<string, unknown> = {},
): ToolResult {
  const offset = (meta.page - 1) * meta.limit;
  const build = (size: number) => {
    const shown = items.slice(0, size);
    const hasMore = offset + shown.length < meta.total;
    // A smaller page size that divides the old one keeps the next page aligned.
    const cut = shown.length < items.length;
    return {
      ...extra,
      total: meta.total,
      page: meta.page,
      limit: meta.limit,
      count: shown.length,
      [key]: shown,
      has_more: hasMore,
      ...(hasMore
        ? { next_page: (offset + shown.length) / (cut ? shown.length : meta.limit) + 1 }
        : {}),
      ...(cut
        ? {
            truncated: true,
            next_limit: shown.length,
            note: `Answer was too long, so ${shown.length} of ${items.length} items are shown. Continue with limit=${shown.length} and page=${(offset + shown.length) / shown.length + 1}, or narrow the filters.`,
          }
        : {}),
    };
  };
  let size = items.length;
  let data = build(size);
  const sizes = divisorsDesc(meta.limit).filter((d) => d < items.length);
  for (const d of sizes) {
    if (JSON.stringify(data, null, 2).length <= CHARACTER_LIMIT) break;
    size = d;
    data = build(size);
  }
  return json(data);
}

/** Page `pageNo` of a list that is already in memory. */
function paged(
  key: string,
  all: unknown[],
  pageNo: number,
  limit: number,
  extra: Record<string, unknown> = {},
): ToolResult {
  const items = all.slice((pageNo - 1) * limit, pageNo * limit);
  return page(key, items, { page: pageNo, limit, total: all.length }, extra);
}

const need = (value: unknown, name: string, action: string) => {
  if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
    throw AppError.badRequest(`'${name}' is required for ${action}.`);
  }
};

type TreeTopic = { id: string; name: string; subtopics?: TreeTopic[] };
type TreeSubject = { id: string; name: string; topics: TreeTopic[] };
type Syllabus = Awaited<ReturnType<ContentService['syllabus']>>;

const subjectsOf = (syllabus: Syllabus) =>
  syllabus.sections.flatMap((s) => s.subjects) as unknown as TreeSubject[];

function findTopic(topics: TreeTopic[], id: string): TreeTopic | undefined {
  for (const t of topics) {
    if (t.id === id) return t;
    const inner = findTopic(t.subtopics ?? [], id);
    if (inner) return inner;
  }
  return undefined;
}

/** Every subject, topic and subtopic whose name contains `needle`, with the path to it. */
function searchTree(syllabus: Syllabus, needle: string) {
  const q = needle.toLowerCase();
  const hits: { level: string; id: string; name: string; path: string[] }[] = [];
  const walk = (topics: TreeTopic[], path: string[], level: string) => {
    for (const t of topics) {
      if (t.name.toLowerCase().includes(q)) hits.push({ level, id: t.id, name: t.name, path });
      walk(t.subtopics ?? [], [...path, t.name], 'subtopic');
    }
  };
  for (const subject of subjectsOf(syllabus)) {
    if (subject.name.toLowerCase().includes(q)) {
      hits.push({ level: 'subject', id: subject.id, name: subject.name, path: [] });
    }
    walk(subject.topics, [subject.name], 'topic');
  }
  return hits;
}

/**
 * The public, read-only tools. Everything here only reads what the REST API already serves to
 * every student, so nothing needs a token.
 */
export function registerPublicTools(
  server: McpServer,
  content: ContentService,
  search: SearchService,
) {
  server.registerTool(
    'browse_syllabus',
    {
      title: 'Browse GATE syllabus',
      description: `Read the official GATE syllabus: papers, syllabus versions, subjects, topics and subtopics, each with the number of previous-year questions that fall under it. Read-only, no sign-in.

action + level:
  - list/paper: every paper (CS, DA, BM, ...).
  - list/version: syllabus versions of one paper (needs paper).
  - get/paper: the syllabus tree of a paper, one page of subjects at a time (needs paper; version optional, latest by default).
  - get/subject: one subject with its topics (needs paper, id).
  - get/topic: one topic or subtopic with its children (needs paper, id).
  - search: subjects/topics/subtopics whose name contains query (needs paper, query).

Examples: "What does the CS syllabus cover?" -> action=get, level=paper, paper="CS". "Find graph topics" -> action=search, paper="CS", query="graph".
Every list is paged: pass page and limit, and keep calling with next_page while has_more is true. Use browse_content to read the questions of a topic: pass the topic id as topic.`,
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'search']).describe('What to do'),
        level: z
          .enum(['paper', 'version', 'subject', 'topic'])
          .optional()
          .describe('What to list or get. Not used by search'),
        paper: z.string().min(1).optional().describe("Paper code, e.g. 'CS' (see list/paper)"),
        version: z
          .string()
          .min(1)
          .optional()
          .describe('Syllabus version id (see list/version). Latest when omitted'),
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Subject or topic id, e.g. 'engineering-mathematics'"),
        query: z.string().min(2).max(200).optional().describe('Name to look for (search only)'),
        page: z.number().int().min(1).default(1).describe('Page number, from 1'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .default(10)
          .describe(`Items per page, at most ${MAX_LIMIT}`),
      }),
      annotations: READ_ONLY,
    },
    async ({ action, level, paper, version, id, query, page: pageNo, limit }) => {
      const label = `${action}${level ? `/${level}` : ''}`;
      if (action === 'search') {
        need(paper, 'paper', label);
        need(query, 'query', label);
        const tree = await content.syllabus(paper!, version);
        const hits = searchTree(tree, query!);
        return paged('results', hits, pageNo, limit, {
          paper: tree.paper,
          version: tree.version.id,
          query,
        });
      }
      need(level, 'level', label);
      if (action === 'list' && level === 'paper') {
        return paged('papers', await content.papers(), pageNo, limit);
      }
      if (action === 'list' && level === 'version') {
        need(paper, 'paper', label);
        return paged('versions', await content.syllabusVersions(paper!), pageNo, limit, { paper });
      }
      if (action === 'get' && level === 'paper') {
        need(paper, 'paper', label);
        const tree = await content.syllabus(paper!, version);
        // The tree is big, so it is paged by subject; each subject keeps its section name.
        const subjects = tree.sections.flatMap((section) =>
          section.subjects.map((subject) => ({ section: section.name, ...subject })),
        );
        return paged('subjects', subjects, pageNo, limit, {
          paper: tree.paper,
          version: tree.version,
        });
      }
      if (action === 'get' && (level === 'subject' || level === 'topic')) {
        need(paper, 'paper', label);
        need(id, 'id', label);
        const tree = await content.syllabus(paper!, version);
        const subjects = subjectsOf(tree);
        const found =
          level === 'subject'
            ? subjects.find((s) => s.id === id)
            : findTopic(
                subjects.flatMap((s) => s.topics),
                id!,
              );
        if (!found) {
          throw AppError.notFound(
            `No ${level} '${id}' in paper ${paper}. Use browse_syllabus action=search to find the right id.`,
          );
        }
        return json({ paper: tree.paper, version: tree.version.id, [level]: found });
      }
      throw AppError.badRequest(
        `'${label}' is not supported. Use list/paper, list/version, get/paper, get/subject, get/topic or search.`,
      );
    },
  );

  server.registerTool(
    'browse_content',
    {
      title: 'Browse GATE previous-year questions',
      description: `Read GATE previous-year question papers, questions and answer keys. Read-only, no sign-in.

action + level:
  - list/edition: every exam paper/year/set of a paper (needs paper).
  - get/edition: one edition, e.g. 'CS-2025-set-1' (needs id).
  - search/question: filter questions by paper, edition, year, yearFrom/yearTo, session, subject, topic, type, marks. Paged.
  - semantic_search/question: find questions by meaning (needs query); same filters. Slower and rate limited.
  - get/question: questions by id (needs ids, up to ${MAX_IDS}); include_answers=true adds each answer.
  - get/answer: answers by question id (needs ids).
  - get/answer_key: the answer key of an edition, paged (needs id).

Every list is paged: pass page and limit, and keep calling with next_page while has_more is true.
Answers: MCQ/MSQ give correctOptions, NAT gives numeric exact or min/max range.
Examples: "2024 CS questions on graphs" -> action=search, level=question, paper="CS", year=2024, topic=<id from browse_syllabus>. "Questions like deadlock" -> action=semantic_search, level=question, query="deadlock".`,
      inputSchema: z.strictObject({
        action: z.enum(['list', 'get', 'search', 'semantic_search']).describe('What to do'),
        level: z.enum(['edition', 'question', 'answer', 'answer_key']).describe('What to act on'),
        id: z.string().min(1).optional().describe("Edition id, e.g. 'CS-2025-set-1'"),
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_IDS)
          .optional()
          .describe('Question ids (get/question, get/answer)'),
        query: z
          .string()
          .min(2)
          .max(200)
          .optional()
          .describe('Text to search by meaning (semantic_search)'),
        include_answers: z
          .boolean()
          .default(false)
          .describe('get/question: also return each question answer'),
        paper: z.string().min(1).optional().describe("Paper code, e.g. 'CS'"),
        edition: z.string().min(1).optional().describe('Only questions of this edition id'),
        year: z.number().int().optional().describe('Exam year, e.g. 2024'),
        yearFrom: z.number().int().optional().describe('First exam year'),
        yearTo: z.number().int().optional().describe('Last exam year'),
        session: z.string().min(1).optional().describe("Set within a year, e.g. 'set-1'"),
        subject: z.string().min(1).optional().describe('Syllabus subject id'),
        topic: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe('One or more syllabus topic ids (any of them); subtopics are included'),
        type: z.enum(['MCQ', 'MSQ', 'NAT']).optional().describe('Question type'),
        marks: z.number().positive().optional().describe('Marks of the question, 1 or 2'),
        page: z.number().int().min(1).default(1).describe('Page number, from 1'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .default(10)
          .describe(`Questions per page, at most ${MAX_LIMIT}`),
      }),
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async (args) => {
      const {
        action,
        level,
        id,
        ids,
        query,
        include_answers: withAnswers,
        page: pageNo,
        limit,
      } = args;
      const label = `${action}/${level}`;
      const filter: QuestionFilter = {
        papers: args.paper ? [args.paper] : undefined,
        edition: args.edition,
        year: args.year,
        yearFrom: args.yearFrom,
        yearTo: args.yearTo,
        session: args.session,
        subjects: args.subject ? [args.subject] : undefined,
        topics: args.topic,
        type: args.type,
        marks: args.marks,
      };

      if (action === 'list' && level === 'edition') {
        need(args.paper, 'paper', label);
        return paged('editions', await content.editions(args.paper!), pageNo, limit, {
          paper: args.paper,
        });
      }
      if (action === 'get' && level === 'edition') {
        need(id, 'id', label);
        return json({ ...(await content.edition(id!)) });
      }
      if (action === 'get' && level === 'answer_key') {
        need(id, 'id', label);
        return paged('answers', await content.answerKey(id!), pageNo, limit, { edition: id });
      }
      if (action === 'get' && level === 'answer') {
        need(ids, 'ids', label);
        return paged('answers', await content.answersByIds(ids!), pageNo, limit);
      }
      if (action === 'get' && level === 'question') {
        need(ids, 'ids', label);
        const questions = await content.questionsByIds(ids!);
        const answers = withAnswers
          ? new Map((await content.answersByIds(ids!)).map((a) => [a.questionId, a]))
          : undefined;
        const items = questions.map((q) => (answers ? { ...q, answer: answers.get(q.id) } : q));
        return paged('questions', items, pageNo, limit);
      }
      if (action === 'search' && level === 'question') {
        const result = await content.questions(filter, pageNo, limit);
        return page('questions', result.items, result.meta);
      }
      if (action === 'semantic_search' && level === 'question') {
        need(query, 'query', label);
        const result = await search.questions(
          query!.trim().replace(/\s+/g, ' '),
          filter,
          pageNo,
          limit,
        );
        return page('questions', result.items, result.meta, { query });
      }
      throw AppError.badRequest(
        `'${label}' is not supported. Use list/edition, get/edition, get/answer_key, get/answer, get/question, search/question or semantic_search/question.`,
      );
    },
  );
}
