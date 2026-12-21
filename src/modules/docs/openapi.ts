import { z } from 'zod';
import { healthService } from '@/modules/health/health.service';
import {
  batchAnswersQuery,
  batchQuestionsQuery,
  bootstrapQuery,
  codeParam,
  expandQuery,
  idParam,
  questionsQuery,
  syllabusQuery,
} from '@/modules/content/content.schema';
import { repeatsQuery, searchQuery, similarQuery } from '@/modules/search/search.schema';
import { ExamInfoQuerySchema, ExamInfoSchema } from '@/modules/exam-info/exam-info.schema';
import { pullQuerySchema } from '@/modules/sync/sync.schema';
import {
  listThreadsQuery,
  runIdParam,
  streamRunQuery,
  threadIdParam,
  transcribeQuery,
} from '@/modules/agent/core/agent.schema';
import { approvalIdParam } from '@/modules/agent/core/agent.hitl';
import { interactionIdParam } from '@/modules/agent/core/agent.ask-user';

type Json = Record<string, unknown>;

// ---- Response bodies, named so a generated client gets readable type names ----------------------

const models = z.registry<{ id: string }>();
const named = <T extends z.ZodType>(id: string, schema: T): T => {
  models.add(schema, { id });
  return schema;
};

named('Paper', z.object({ id: z.string(), code: z.string(), name: z.string() }));
const subjectMarks = z.record(z.string(), z.number());
named(
  'PaperWeightage',
  z.object({
    paperCode: z.string(),
    subjects: z.record(z.string(), z.string()),
    topics: z
      .record(
        z.string(),
        z.object({
          name: z.string(),
          subjectId: z.string(),
          q1: z.number().int(),
          q2: z.number().int(),
          otherQ: z.number().int(),
          marks: z.number(),
        }),
      )
      .optional(),
    editions: z.array(
      z.object({
        editionId: z.string(),
        year: z.number().int(),
        session: z.string().nullable().optional(),
        subjectMarks,
        subjectBreakdown: z
          .record(
            z.string(),
            z.object({
              q1: z.number().int(),
              q2: z.number().int(),
              otherQ: z.number().int(),
              marks: z.number(),
            }),
          )
          .optional(),
        types: z.record(z.string(), z.object({ questions: z.number().int(), marks: z.number() })),
      }),
    ),
    years: z.array(z.object({ year: z.number().int(), papers: z.number().int(), subjectMarks })),
  }),
);
named(
  'Edition',
  z.object({
    id: z.string(),
    paperCode: z.string(),
    year: z.number().int(),
    session: z.string().nullable(),
    organisingInstitute: z.string().nullable(),
    durationMinutes: z.number().int(),
    totalQuestions: z.number().int(),
    totalMarks: z.number(),
    markingScheme: z.unknown(),
    typeTotals: z
      .record(z.string(), z.object({ questions: z.number().int(), marks: z.number() }))
      .optional(),
  }),
);
named(
  'Document',
  z.object({
    id: z.string(),
    kind: z.string(),
    title: z.string(),
    officialUrl: z.string(),
    sourcePageUrl: z.string().optional(),
  }),
);
const SyllabusVersion = named(
  'SyllabusVersion',
  z.object({
    id: z.string(),
    label: z.string(),
    fromYear: z.number().int(),
    toYear: z.number().int(),
    document: z.object({ id: z.string(), officialUrl: z.string() }).optional(),
  }),
);
interface TopicNodeShape {
  id: string;
  name: string;
  questionCount: number;
  subtopics: TopicNodeShape[];
}
const TopicNode: z.ZodType<TopicNodeShape> = named(
  'TopicNode',
  z.object({
    id: z.string(),
    name: z.string(),
    questionCount: z.number().int(),
    get subtopics(): z.ZodArray<z.ZodType<TopicNodeShape>> {
      return z.array(TopicNode);
    },
  }),
);
named(
  'Syllabus',
  z.object({
    paper: z.object({ code: z.string(), name: z.string() }),
    version: SyllabusVersion,
    sections: z.array(
      z.object({
        name: z.string(),
        officialCode: z.string().nullable(),
        subjects: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            shared: z.boolean(),
            questionCount: z.number().int(),
            yearFrom: z.number().int().nullable().optional(),
            yearTo: z.number().int().nullable().optional(),
            topics: z.array(TopicNode),
          }),
        ),
      }),
    ),
  }),
);
const TopicRef = named(
  'TopicRef',
  z.object({ id: z.string(), name: z.string(), subject: z.string() }),
);
named(
  'Question',
  z.object({
    id: z.string(),
    paper: z.object({ code: z.string(), name: z.string() }),
    edition: z.object({ id: z.string(), year: z.number().int(), session: z.string().nullable() }),
    originalNumber: z.number().int(),
    type: z.enum(['MCQ', 'MSQ', 'NAT']),
    marks: z.number(),
    difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
    negativeMarks: z.number(),
    content: z.unknown().describe('Question body (structured blocks)'),
    options: z.unknown().describe('Answer options; empty for NAT'),
    topics: z.array(TopicRef),
    source: z.object({ documentId: z.string(), page: z.number().int().nullable() }).optional(),
    version: z.number().int(),
  }),
);
named(
  'Answer',
  z.object({
    questionId: z.string(),
    type: z.enum(['MCQ', 'MSQ', 'NAT']),
    answerKeyVersion: z.number().int(),
    correctOptions: z.array(z.string()).optional(),
    numeric: z
      .union([
        z.object({ exact: z.number() }),
        z.object({ min: z.number().nullable(), max: z.number().nullable() }),
      ])
      .optional(),
    unit: z.string().nullable().optional(),
    precision: z.number().nullable().optional(),
  }),
);
named(
  'Asset',
  z.object({
    id: z.string(),
    url: z.string(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    altText: z.string().nullable(),
  }),
);
named(
  'Hint',
  z.object({
    questionId: z.string(),
    position: z.number().int().describe('1 is the first, easiest hint'),
    content: z.unknown().describe('Hint body (structured blocks)'),
  }),
);
named(
  'Solution',
  z.object({
    questionId: z.string(),
    content: z.unknown().describe('Worked solution (structured blocks)'),
    version: z.number().int(),
  }),
);
named(
  'PageMeta',
  z.object({
    page: z.number().int(),
    limit: z.number().int(),
    total: z.number().int(),
    totalPages: z.number().int(),
  }),
);
named(
  'Error',
  z.object({
    error: z.object({
      code: z.string().describe('Stable machine-readable code, e.g. NOT_FOUND'),
      message: z.string(),
      details: z.unknown().optional(),
      requestId: z.string().describe('Same value as the X-Request-Id response header'),
    }),
  }),
);
const Health = z.object({
  status: z.literal('ok'),
  version: z.string(),
  uptimeSeconds: z.number(),
  timestamp: z.string(),
});

// ---- Conversion helpers --------------------------------------------------------------------------

/** A zod schema as JSON Schema, with the parts OpenAPI does not want removed. */
function clean(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(clean);
  if (node && typeof node === 'object') {
    const out: Json = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '$schema' || k === '$id') continue;
      if (k === 'additionalProperties' && v === false) continue;
      // zod writes the safe-integer range for every integer; it says nothing useful.
      if ((k === 'minimum' || k === 'maximum') && Math.abs(Number(v)) === Number.MAX_SAFE_INTEGER) {
        continue;
      }
      out[k] = clean(v);
    }
    return out;
  }
  return node;
}

/** Splits an object schema into OpenAPI parameters (one per property). */
function parameters(schema: z.ZodType, where: 'query' | 'path'): Json[] {
  const js = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
    properties?: Record<string, Json>;
    required?: string[];
    allOf?: { properties?: Record<string, Json>; required?: string[] }[];
  };
  const parts = [js, ...(js.allOf ?? [])];
  const out: Json[] = [];
  for (const part of parts) {
    for (const [name, prop] of Object.entries(part.properties ?? {})) {
      out.push({
        name,
        in: where,
        required: where === 'path' || (part.required ?? []).includes(name),
        schema: clean(prop),
      });
    }
  }
  return out;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const envelope = (data: Json, paged = false, withAssets = false) => ({
  type: 'object',
  properties: {
    data,
    ...(paged ? { meta: ref('PageMeta') } : {}),
    ...(withAssets
      ? {
          assets: {
            type: 'object',
            description: 'Only with `expand=assets`: the images the questions use, by asset id.',
            additionalProperties: ref('Asset'),
          },
        }
      : {}),
  },
  required: ['data'],
});
const list = (name: string) => ({ type: 'array', items: ref(name) });

// ---- The operations ----------------------------------------------------------------------------

interface Operation {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  tag: string;
  summary: string;
  description?: string;
  params?: z.ZodType;
  query?: z.ZodType;
  /** The `data` part of the success body. Omit for a redirect. */
  data?: Json;
  paged?: boolean;
  /** Other statuses this operation can answer. */
  errors?: number[];
  admin?: boolean;
  redirect?: boolean;
  limited?: boolean;
  /** Also accepts `expand=assets`, which adds an `assets` object next to `data`. */
  withAssets?: boolean;
}

const ASSETS_NOTE =
  'Add `expand=assets` to also get an `assets` object next to `data`: the images the questions use, keyed by asset id (same shape as `GET /assets/{id}`), so the app needs no extra request per image.';

const assetMap = { type: 'object', additionalProperties: ref('Asset') };

const QUESTION_FILTERS =
  'The `paper`, `subject` and `topic` filters accept comma-separated IDs. A question can match any ID within each filter. Combine them with `year`, `yearFrom`, `yearTo`, `session`, `type` (MCQ, MSQ, NAT), `marks` and `edition`. Pages are 1-based, `limit` is at most 100. Add `expand=assets` to also get an `assets` object next to `data`: the images the questions use, keyed by asset id, so the app needs no extra request per image.';

export const operations: Operation[] = [
  {
    method: 'get',
    path: '/health',
    tag: 'Health',
    summary: 'Is the server up',
    data: z.toJSONSchema(Health) as Json,
  },
  {
    method: 'get',
    path: '/exam-info',
    tag: 'App',
    summary: 'Active GATE exam schedule, milestones, announcements, and official links',
    description:
      'Returns the verified schedule, important dates, announcements, and official links for the active GATE exam cycle (or `?year=2027`). Supports `ETag` / `If-None-Match`.',
    query: ExamInfoQuerySchema,
    data: z.toJSONSchema(ExamInfoSchema) as Json,
    errors: [400, 404],
  },
  {
    method: 'get',
    path: '/app-config',
    tag: 'App',
    summary: 'The update policy for the app',
    description:
      'Empty strings mean "no policy". An app older than `minAppVersion` must be updated; one older than `recommendedAppVersion` is only asked. Apps announce their build with `X-App-Version` / `X-App-Build`; the headers are advisory and only counted.',
    data: {
      type: 'object',
      properties: {
        minAppVersion: { type: 'string', examples: ['1.6.0', ''] },
        recommendedAppVersion: { type: 'string', examples: ['1.7.0', ''] },
      },
    },
  },
  {
    method: 'get',
    path: '/health/db',
    tag: 'Health',
    summary: 'Is the database up (also wakes it)',
    data: {
      type: 'object',
      properties: { status: { type: 'string' }, database: { type: 'string' } },
    },
    errors: [500],
  },
  { method: 'get', path: '/papers', tag: 'Content', summary: 'All papers', data: list('Paper') },
  {
    method: 'get',
    path: '/papers/{code}',
    tag: 'Content',
    summary: 'Editions (years and sessions) of a paper',
    params: codeParam,
    data: list('Edition'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/papers/{code}/weightage',
    tag: 'Content',
    summary: 'Question types and historical subject marks by paper',
    description:
      'Complete published editions only. A question is split equally across distinct subjects. Each year averages its available editions. Missing years are omitted. No answers.',
    params: codeParam,
    data: ref('PaperWeightage'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/papers/{code}/syllabus/versions',
    tag: 'Syllabus',
    summary: 'Syllabus versions of a paper',
    params: codeParam,
    data: list('SyllabusVersion'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/papers/{code}/syllabus',
    tag: 'Syllabus',
    summary: 'Syllabus tree with question counts',
    description: 'The latest version unless `version` is given.',
    params: codeParam,
    query: syllabusQuery,
    data: ref('Syllabus'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/bootstrap',
    tag: 'Bundles',
    summary: 'Everything the first screens need, in one request',
    description:
      'Papers plus, for each wanted paper (all when `papers` is omitted), its editions, syllabus versions and latest syllabus. Replaces `/papers`, `/papers/{code}`, `/papers/{code}/syllabus/versions` and `/papers/{code}/syllabus`. `contentVersion` changes when content is imported.',
    query: bootstrapQuery,
    data: {
      type: 'object',
      properties: {
        contentVersion: { type: 'string' },
        papers: list('Paper'),
        byPaper: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              editions: list('Edition'),
              syllabusVersions: list('SyllabusVersion'),
              syllabus: ref('Syllabus'),
            },
          },
        },
      },
    },
    errors: [404],
  },
  {
    method: 'get',
    path: '/content/version',
    tag: 'Bundles',
    summary: 'Fingerprint of the content',
    description:
      'Changes whenever content is imported, added or removed. Compare it with the value stored on the device to know whether the stored copy is still current. Always revalidated (`Cache-Control: no-cache`).',
    data: { type: 'object', properties: { version: { type: 'string' } } },
  },
  {
    method: 'get',
    path: '/editions/{id}/bundle',
    tag: 'Bundles',
    summary: 'An edition with its documents, all questions and their images',
    description:
      'Replaces `/editions/{id}`, `/editions/{id}/documents`, the pages of `/editions/{id}/questions` and one `/assets/{id}` per image. Never carries answers.',
    params: idParam,
    data: {
      type: 'object',
      properties: {
        edition: ref('Edition'),
        documents: list('Document'),
        questions: list('Question'),
        assets: assetMap,
      },
    },
    errors: [404],
  },
  {
    method: 'get',
    path: '/batch/questions',
    withAssets: true,
    tag: 'Bundles',
    summary: 'Several questions in one request',
    description: `\`ids\` is a comma-separated list of at most 100 ids. The answer keeps the order of \`ids\` and leaves out ids the server does not have. ${ASSETS_NOTE}`,
    query: batchQuestionsQuery,
    data: list('Question'),
  },
  {
    method: 'get',
    path: '/batch/answers',
    tag: 'Bundles',
    summary: 'Several answers in one request',
    description:
      '`ids` is a comma-separated list of at most 100 question ids. The answer keeps the order of `ids` and leaves out ids without an answer.',
    query: batchAnswersQuery,
    data: list('Answer'),
  },
  {
    method: 'get',
    path: '/editions/{id}',
    tag: 'Content',
    summary: 'One edition',
    params: idParam,
    data: ref('Edition'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/editions/{id}/questions',
    withAssets: true,
    tag: 'Questions',
    summary: 'Questions of an edition',
    description: QUESTION_FILTERS,
    params: idParam,
    query: questionsQuery,
    data: list('Question'),
    paged: true,
    errors: [404],
  },
  {
    method: 'get',
    path: '/editions/{id}/answer-key',
    tag: 'Questions',
    summary: 'Answers of every question in an edition',
    params: idParam,
    data: list('Answer'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/editions/{id}/documents',
    tag: 'Documents',
    summary: 'Official documents (question paper, answer key) of an edition',
    params: idParam,
    data: list('Document'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/syllabus-versions/{id}/documents',
    tag: 'Documents',
    summary: 'Official documents of a syllabus version',
    params: idParam,
    data: list('Document'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/questions',
    withAssets: true,
    tag: 'Questions',
    summary: 'Search questions with filters',
    description: QUESTION_FILTERS,
    query: questionsQuery,
    data: list('Question'),
    paged: true,
  },
  {
    method: 'get',
    path: '/questions/{id}',
    withAssets: true,
    tag: 'Questions',
    summary: 'One question (never carries the answer)',
    description: ASSETS_NOTE,
    params: idParam,
    query: expandQuery,
    data: ref('Question'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/questions/{id}/answer',
    tag: 'Questions',
    summary: 'The answer of one question',
    params: idParam,
    data: ref('Answer'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/questions/{id}/hints',
    tag: 'Questions',
    summary: 'Hints for one question, easiest first',
    description:
      'An empty list when the question has no hints. Hints never travel with the question, so a student sees one only after asking for it.',
    params: idParam,
    data: list('Hint'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/questions/{id}/solution',
    tag: 'Questions',
    summary: 'The worked solution of one question',
    description:
      '404 when none was written. A solution never travels with the question or the answer, so a student sees it only after submitting (FR-API-02).',
    params: idParam,
    data: ref('Solution'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/questions/{id}/similar',
    tag: 'Search',
    summary: 'Questions similar to this one',
    params: idParam,
    query: similarQuery,
    data: list('Question'),
    errors: [404, 503],
    limited: true,
  },
  {
    method: 'get',
    path: '/questions/{id}/repeats',
    tag: 'Search',
    summary: 'Questions that repeat this one in other exam years',
    description:
      'Finds identical or near-identical questions in other exam years using vector similarity floor 0.9. Excludes same-year questions.',
    params: idParam,
    query: repeatsQuery,
    data: list('Question'),
    errors: [404, 503],
    limited: true,
  },
  {
    method: 'get',
    path: '/search',
    withAssets: true,
    tag: 'Search',
    summary: 'Search questions by wording or meaning',
    description: `Uses Fuse.js fuzzy wording search by default, so existing clients need no changes. Set mode=semantic to find questions by meaning using the vector search index. ${QUESTION_FILTERS}`,
    query: searchQuery,
    data: list('Question'),
    paged: true,
    errors: [503],
    limited: true,
  },
  {
    method: 'get',
    path: '/assets/{id}',
    tag: 'Content',
    summary: 'An image used in a question, with its full address',
    params: idParam,
    data: ref('Asset'),
    errors: [404],
  },
  {
    method: 'get',
    path: '/documents/{id}/download',
    tag: 'Documents',
    summary: 'Redirects to the official PDF',
    params: idParam,
    redirect: true,
    errors: [404],
  },
  {
    method: 'post',
    path: '/admin/cache/clear',
    tag: 'Admin',
    summary: 'Drop the in-memory caches (after an import)',
    description:
      'Only exists when the server has `ADMIN_TOKEN`. Send `Authorization: Bearer <token>`.',
    admin: true,
    data: { type: 'object', properties: { cleared: { type: 'integer' } } },
  },
  {
    method: 'get',
    path: '/admin/embed',
    tag: 'Admin',
    summary: 'State of the search index sync',
    admin: true,
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/admin/embed',
    tag: 'Admin',
    summary: 'Start the search index sync in the background',
    admin: true,
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/challenge',
    tag: 'Auth',
    summary: 'Issue a signed challenge nonce for Google sign-in',
    errors: [400, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/google',
    tag: 'Auth',
    summary: 'Exchange a Google ID token for Dialo-style session tokens',
    errors: [400, 401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/google/desktop-code',
    tag: 'Auth',
    summary: 'Exchange a desktop Google OAuth authorization code for session tokens',
    errors: [400, 401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/register',
    tag: 'Auth',
    summary: 'Register a new account with email and password',
    errors: [400, 403, 409, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/login',
    tag: 'Auth',
    summary: 'Sign in with email and password',
    errors: [400, 401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/password',
    tag: 'Auth',
    summary: 'Set or change password for the signed-in user',
    errors: [400, 401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/refresh',
    tag: 'Auth',
    summary: 'Rotate a refresh token and issue a new access JWT',
    errors: [400, 401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/logout',
    tag: 'Auth',
    summary: 'Revoke the current device session',
    errors: [401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/auth/deletion-challenge',
    tag: 'Auth',
    summary: 'Issue a fresh challenge nonce bound to account deletion',
    errors: [401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/me',
    tag: 'Auth',
    summary: 'Get the signed-in user profile',
    errors: [401, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'delete',
    path: '/me',
    tag: 'Auth',
    summary: 'Delete the signed-in user account and cloud progress',
    errors: [400, 401, 403, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/sessions',
    tag: 'Auth',
    summary: 'List device sessions for the signed-in user',
    errors: [400, 401, 503],
    data: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
  {
    method: 'delete',
    path: '/sessions/{id}',
    tag: 'Auth',
    summary: 'Revoke a device session by ID',
    params: idParam,
    errors: [400, 401, 403, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/custom-tests/preview',
    withAssets: true,
    tag: 'CustomTests',
    summary: 'Preview ordered question sets for a custom test (never carries answers)',
    description:
      'Accepts filter, ordering (`sequential`, `random`, `adaptive`), and balance (`as_it_comes`, `equal_per_subject`, `equal_per_paper`) options in JSON body and splits matching questions into deterministic seeded sets.',
    errors: [400],
    data: {
      type: 'object',
      properties: {
        totalMatching: { type: 'integer' },
        tests: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              index: { type: 'integer' },
              questionIds: { type: 'array', items: { type: 'string' } },
              sourceEditionIds: { type: 'array', items: { type: 'string' } },
              questionCount: { type: 'integer' },
              totalMarks: { type: 'number' },
              questions: list('Question'),
            },
          },
        },
      },
    },
  },
  {
    method: 'delete',
    path: '/sync/progress',
    tag: 'Sync',
    summary: "Permanently reset the signed-in user's cloud study progress",
    description: 'Deletes attempts, bookmarks, review flags, topic progress and exam records while preserving the account, sessions and preferences.',
    errors: [401, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/sync/pull',
    tag: 'Sync',
    summary: 'Pull cloud study progress snapshot or delta',
    query: pullQuerySchema,
    errors: [400, 401, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/sync/push',
    tag: 'Sync',
    summary: 'Push local study progress changes to the cloud',
    errors: [400, 401, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/agent/status',
    tag: 'Agent',
    summary: 'Agent server status and registered plugins (auth-only)',
    errors: [401, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/agent/transcribe',
    tag: 'Agent',
    summary: 'Transcribe raw audio bytes to text using configurable STT provider',
    query: transcribeQuery,
    errors: [400, 401, 502, 503],
    data: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
      },
    },
  },
  {
    method: 'post',
    path: '/agent/threads',
    tag: 'Agent',
    summary: 'Create a conversation thread for a registered agent',
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/agent/threads',
    tag: 'Agent',
    summary: 'List conversation threads for the signed-in user',
    query: listThreadsQuery,
    errors: [400, 401, 503],
    data: { type: 'array', items: { type: 'object', additionalProperties: true } },
    paged: true,
  },
  {
    method: 'get',
    path: '/agent/threads/{threadId}',
    tag: 'Agent',
    summary: 'Hydrate a conversation thread with activeRunId and messages',
    params: threadIdParam,
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'patch',
    path: '/agent/threads/{threadId}',
    tag: 'Agent',
    summary: 'Rename, pin, or update state/mode of a conversation thread',
    params: threadIdParam,
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'delete',
    path: '/agent/threads/{threadId}',
    tag: 'Agent',
    summary: 'Soft-delete a conversation thread and purge data asynchronously',
    params: threadIdParam,
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/agent/threads/{threadId}/runs',
    tag: 'Agent',
    summary: 'Start a detached AG-UI agent run (202 Accepted)',
    params: threadIdParam,
    errors: [400, 401, 404, 409, 429, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/agent/runs/{runId}',
    tag: 'Agent',
    summary: 'Get status, lastSeq, traceId, and usage snapshot for a run',
    params: runIdParam,
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/agent/runs/{runId}/cancel',
    tag: 'Agent',
    summary: 'Idempotently cancel an active or paused agent run from chat',
    params: runIdParam,
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/agent/approvals/{approvalId}/decision',
    tag: 'Agent',
    summary: 'Submit an authorized approve/edit/reject/respond HITL decision',
    params: approvalIdParam,
    errors: [400, 401, 404, 409, 410, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'post',
    path: '/agent/interactions/{interactionId}/answer',
    tag: 'Agent',
    summary: 'Submit validated structured answers for an ask_user_question interaction',
    description:
      'Supports question types: `single_select`, `multi_select`, `text`, `textarea`, `number`, `slider`, `rating`, `date` (`YYYY-MM-DD`), `date_range` (`{ start, end }`), `time` (`HH:mm`), and `boolean`.',
    params: interactionIdParam,
    errors: [400, 401, 404, 409, 410, 503],
    data: { type: 'object', additionalProperties: true },
  },
  {
    method: 'get',
    path: '/agent/runs/{runId}/stream',
    tag: 'Agent',
    summary: 'Rejoinable AG-UI SSE event stream (supports Last-Event-ID / afterSeq)',
    params: runIdParam,
    query: streamRunQuery,
    errors: [400, 401, 404, 503],
    data: { type: 'object', additionalProperties: true },
  },
];

const errorResponse = (description: string, headers?: Json) => ({
  description,
  ...(headers ? { headers } : {}),
  content: { 'application/json': { schema: ref('Error') } },
});

const ERROR_TEXT: Record<number, string> = {
  400: 'Validation failed (`details` says which field)',
  401: 'Missing or wrong admin token',
  404: 'Not found',
  429: 'Rate limit reached; wait `Retry-After` seconds',
  500: 'Unexpected error; quote the `requestId`',
  503: 'Not ready or provider down; wait `Retry-After` seconds',
};

function operationJson(op: Operation): Json {
  const params = [
    ...(op.params ? parameters(op.params, 'path') : []),
    ...(op.query ? parameters(op.query, 'query') : []),
  ];
  const retry = {
    'Retry-After': { description: 'Seconds to wait', schema: { type: 'integer' } },
  };
  const errors = new Set<number>([
    ...(op.errors ?? []),
    ...(op.query ? [400] : []),
    ...(op.params ? [400] : []),
    ...(op.admin ? [401] : []),
    429,
    500,
  ]);
  const responses: Record<string, Json> = op.redirect
    ? {
        '302': {
          description: 'Redirect to the official document',
          headers: { Location: { schema: { type: 'string' } } },
        },
      }
    : {
        '200': {
          description: 'OK',
          headers: { 'X-Request-Id': { schema: { type: 'string' } } },
          content: {
            'application/json': { schema: envelope(op.data ?? {}, op.paged, op.withAssets) },
          },
        },
      };
  for (const status of [...errors].sort()) {
    responses[String(status)] = errorResponse(
      ERROR_TEXT[status] ?? 'Error',
      status === 429 || status === 503 ? retry : undefined,
    );
  }
  return {
    tags: [op.tag],
    summary: op.summary,
    ...(op.description ? { description: op.description } : {}),
    operationId: `${op.method}${op.path
      .replace(/\{(\w+)\}/g, '-by-$1')
      .split(/[^a-zA-Z0-9]+/)
      .filter(Boolean)
      .map((w) => w[0]!.toUpperCase() + w.slice(1))
      .join('')}`,
    ...(params.length ? { parameters: params } : {}),
    ...(op.admin ? { security: [{ adminToken: [] }] } : {}),
    responses,
  };
}

/** The OpenAPI 3.1 document for everything under /api/v1. */
export function buildOpenApi(): Json {
  const converted = z.toJSONSchema(models, {
    uri: (id) => `#/components/schemas/${id}`,
    io: 'output',
    unrepresentable: 'any',
  }) as { schemas: Record<string, unknown> };

  const paths: Record<string, Json> = {};
  for (const op of operations) {
    (paths[op.path] ??= {})[op.method] = operationJson(op);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'PYQDeck Gate API',
      version: healthService.getStatus().version,
      description:
        'Read-only previous-year GATE questions, answers and syllabus. Success bodies are `{ data, meta? }`; errors are `{ error: { code, message, details?, requestId } }`.',
    },
    servers: [{ url: '/api/v1' }],
    tags: [
      'Health',
      'Content',
      'Bundles',
      'Syllabus',
      'Questions',
      'Documents',
      'Search',
      'Admin',
      'Auth',
      'Sync',
      'Agent',
    ].map((name) => ({ name })),
    paths,
    components: {
      schemas: clean(converted.schemas) as Json,
      securitySchemes: { adminToken: { type: 'http', scheme: 'bearer' } },
    },
  };
}
