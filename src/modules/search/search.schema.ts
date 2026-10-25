import { z } from 'zod';
import { questionsQuery } from '@/modules/content/content.schema';

export const MIN_QUERY = 2;
export const MAX_QUERY = 200;

/** Query of `GET /search`: the question filters plus the text to look for. */
export const searchQuery = z
  .object({
    mode: z.enum(['semantic', 'fuzzy']).default('fuzzy'),
    q: z
      .string()
      .transform((s) => s.trim().replace(/\s+/g, ' '))
      .pipe(
        z
          .string()
          .min(MIN_QUERY, `Type at least ${MIN_QUERY} characters`)
          .max(MAX_QUERY, `At most ${MAX_QUERY} characters`)
          .regex(/[a-zA-Z0-9]/, 'Add some letters or numbers'),
      ),
  })
  .and(questionsQuery);

export const similarQuery = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(5),
});

export const repeatsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(5),
  samePaper: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((v) => (v === undefined ? true : v === true || v === 'true')),
  paper: z.string().optional(),
});
