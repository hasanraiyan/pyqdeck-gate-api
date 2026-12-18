import { z } from 'zod';
import { MAX_PAGE_SIZE } from '@/common/utils/pagination';

const csv = z.string().transform((s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
);

const numItem = z.string().transform((s) => Number(s));

/** Query of `GET /questions` (SRS Appendix B.2). */
export const questionsQuery = z
  .object({
    paper: csv.optional(),
    edition: z.string().min(1).optional(),
    year: csv.pipe(z.array(numItem.pipe(z.number().int())).min(1)).optional(),
    yearFrom: z.coerce.number().int().optional(),
    yearTo: z.coerce.number().int().optional(),
    session: z.string().min(1).optional(),
    subject: csv.pipe(z.array(z.string()).min(1)).optional(),
    /** One topic id, or several separated by commas (any of them). */
    topic: csv.optional(),
    type: csv.pipe(z.array(z.enum(['MCQ', 'MSQ', 'NAT'])).min(1)).optional(),
    marks: csv.pipe(z.array(numItem.pipe(z.number().positive())).min(1)).optional(),
    difficulty: csv.pipe(z.array(z.enum(['easy', 'medium', 'hard'])).min(1)).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
    /** Opt-in extras, comma-separated. `assets` adds the images the questions use as a sibling `assets` map. */
    expand: csv.optional(),
  })
  .refine((q) => q.yearFrom === undefined || q.yearTo === undefined || q.yearFrom <= q.yearTo, {
    message: 'yearFrom must not be after yearTo',
    path: ['yearFrom'],
  });

export const idParam = z.object({ id: z.string().min(1) });
export const codeParam = z.object({ code: z.string().min(1) });
export const syllabusQuery = z.object({
  version: z.string().min(1).optional(),
  expand: csv.optional(),
});

/** Most ids one batch request may carry. */
export const MAX_BATCH_IDS = 100;

const idList = csv.pipe(z.array(z.string().min(1)).min(1).max(MAX_BATCH_IDS));

/** Query of `GET /batch/questions`. */
export const batchQuestionsQuery = z.object({
  ids: idList,
  expand: csv.optional(),
});

/** Query of `GET /batch/answers`. */
export const batchAnswersQuery = z.object({ ids: idList });

/** Query of `GET /bootstrap`: the papers to include (all when omitted). */
export const bootstrapQuery = z.object({
  papers: csv.optional(),
  expand: csv.optional(),
});

/** Whether the request asked for the images alongside the questions. */
export const wantsAssets = (expand: string[] | undefined) => expand?.includes('assets') ?? false;

/** Whether the request asked for per-subject year ranges on syllabus responses. */
export const wantsYears = (expand: string[] | undefined) => expand?.includes('years') ?? false;

/** Whether the request asked for question difficulty labels (`FR-CST-BE-01`). */
export const wantsDifficulty = (expand: string[] | undefined) =>
  expand?.includes('difficulty') ?? false;

/** Query of `GET /questions/:id`: only the opt-in extras. */
export const expandQuery = z.object({ expand: csv.optional() });
