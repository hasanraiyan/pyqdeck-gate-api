import { z } from 'zod';
import { MAX_PAGE_SIZE } from '@/common/utils/pagination';

const csv = z.string().transform((s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
);

/** Query of `GET /questions` (SRS Appendix B.2). */
export const questionsQuery = z
  .object({
    paper: csv.optional(),
    edition: z.string().min(1).optional(),
    year: z.coerce.number().int().optional(),
    yearFrom: z.coerce.number().int().optional(),
    yearTo: z.coerce.number().int().optional(),
    session: z.string().min(1).optional(),
    subject: z.string().min(1).optional(),
    /** One topic id, or several separated by commas (any of them). */
    topic: csv.optional(),
    type: z.enum(['MCQ', 'MSQ', 'NAT']).optional(),
    marks: z.coerce.number().positive().optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
  })
  .refine((q) => q.yearFrom === undefined || q.yearTo === undefined || q.yearFrom <= q.yearTo, {
    message: 'yearFrom must not be after yearTo',
    path: ['yearFrom'],
  });

export const idParam = z.object({ id: z.string().min(1) });
export const codeParam = z.object({ code: z.string().min(1) });
export const syllabusQuery = z.object({ version: z.string().min(1).optional() });
