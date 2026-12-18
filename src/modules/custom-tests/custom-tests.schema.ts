import { z } from 'zod';

/** Request body for `POST /custom-tests/preview` (`FR-CST-BE-03`). */
export const customTestPreviewBody = z
  .object({
    papers: z.array(z.string().min(1)).min(1).max(10).optional(),
    subjects: z.array(z.string().min(1)).max(100).optional(),
    topics: z.array(z.string().min(1)).max(500).optional(),
    years: z.array(z.number().int()).max(100).optional(),
    yearFrom: z.number().int().optional(),
    yearTo: z.number().int().optional(),
    types: z.array(z.enum(['MCQ', 'MSQ', 'NAT'])).min(1).max(3).optional(),
    marks: z.array(z.number().positive()).max(10).optional(),
    difficulty: z.array(z.enum(['easy', 'medium', 'hard'])).min(1).max(3).optional(),
    includeQuestionIds: z.array(z.string().min(1)).max(2000).optional(),
    excludeQuestionIds: z.array(z.string().min(1)).max(5000).optional(),
    count: z.number().int().min(1).max(200).default(20),
    tests: z.number().int().min(1).max(20).default(1),
    order: z.enum(['sequential', 'random', 'adaptive']).default('random'),
    balance: z.enum(['as_it_comes', 'equal_per_subject', 'equal_per_paper']).default('as_it_comes'),
    seed: z.string().min(1).max(128).optional(),
    expand: z.array(z.string().min(1)).max(10).optional(),
  })
  .refine((b) => b.yearFrom === undefined || b.yearTo === undefined || b.yearFrom <= b.yearTo, {
    message: 'yearFrom must not be after yearTo',
    path: ['yearFrom'],
  });

export type CustomTestPreviewInput = z.infer<typeof customTestPreviewBody>;
