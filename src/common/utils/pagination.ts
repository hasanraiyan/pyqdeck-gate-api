import { z } from 'zod';
import type { PageMeta } from '@/common/http/respond';

export const MAX_PAGE_SIZE = 100;

/** Reusable query schema for list endpoints: `?page=1&limit=20`. */
export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
});

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

/** Converts a page query into the offset/limit pair a repository needs. */
export function toOffsetLimit({ page, limit }: PaginationQuery) {
  return { offset: (page - 1) * limit, limit };
}

export function buildPageMeta({ page, limit }: PaginationQuery, total: number): PageMeta {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}
