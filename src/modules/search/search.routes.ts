import { Router, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { z } from 'zod';
import { ok } from '@/common/http/respond';
import { cacheControl } from '@/common/middlewares/cache-control';
import { clientKey } from '@/common/middlewares/client-ip';
import { validate } from '@/common/middlewares/validate';
import { buildPageMeta } from '@/common/utils/pagination';
import { env } from '@/config/env';
import type { Db } from '@/db/db';
import { ContentRepository } from '@/modules/content/content.repository';
import { idParam } from '@/modules/content/content.schema';
import type { Embedder } from '@/modules/search/embeddings';
import { SearchRepository } from '@/modules/search/search.repository';
import { searchQuery, similarQuery } from '@/modules/search/search.schema';
import { SearchService } from '@/modules/search/search.service';

const checked = <P, Q>(res: Response) => res.locals.validated as { params: P; query: Q };

/** `GET /search` and `GET /questions/:id/similar`. Mounted at /api/v1. */
export function createSearchRouter(
  db: Db,
  embedder: Embedder,
  httpMaxAgeSeconds = env.HTTP_CACHE_MAX_AGE_S,
) {
  const service = new SearchService(
    new SearchRepository(db),
    new ContentRepository(db),
    embedder,
    env.SEARCH_SIMILARITY_FLOOR,
  );
  const router = Router();
  router.use(cacheControl(httpMaxAgeSeconds));

  // Each search costs an embedding call, so it has its own, smaller limit.
  const limiter = rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.SEARCH_RATE_LIMIT_MAX,
    keyGenerator: clientKey(env.TRUST_CLOUDFLARE_IP),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many searches. Slow down.' } },
  });

  router.get('/search', limiter, validate({ query: searchQuery }), async (_req, res) => {
    const { query } = checked<unknown, z.infer<typeof searchQuery>>(res);
    const { q, page, limit, paper, topic, ...rest } = query;
    const result = await service.questions(
      q,
      { ...rest, papers: paper, topics: topic },
      page,
      limit,
    );
    ok(res, result.items, buildPageMeta({ page, limit }, result.meta.total));
  });

  router.get(
    '/questions/:id/similar',
    limiter,
    validate({ params: idParam, query: similarQuery }),
    async (_req, res) => {
      const { params, query } = checked<{ id: string }, z.infer<typeof similarQuery>>(res);
      ok(res, await service.similar(params.id, query.limit));
    },
  );

  return router;
}
