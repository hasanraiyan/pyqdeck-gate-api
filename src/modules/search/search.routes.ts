import { Router, type Response } from 'express';
import type { z } from 'zod';
import { ok } from '@/common/http/respond';
import { cacheControl } from '@/common/middlewares/cache-control';
import { limiter } from '@/common/middlewares/rate-limit';
import { validate } from '@/common/middlewares/validate';
import { buildPageMeta } from '@/common/utils/pagination';
import { env } from '@/config/env';
import type { Db } from '@/db/db';
import { ContentRepository } from '@/modules/content/content.repository';
import { publicAssets } from '@/modules/content/content.routes';
import { idParam, wantsAssets, wantsDifficulty } from '@/modules/content/content.schema';
import { ContentService } from '@/modules/content/content.service';
import type { Embedder } from '@/modules/search/embeddings';
import { SearchRepository } from '@/modules/search/search.repository';
import { repeatsQuery, searchQuery, similarQuery } from '@/modules/search/search.schema';
import { SearchService } from '@/modules/search/search.service';

export const createSearchService = (db: Db, embedder: Embedder) =>
  new SearchService(
    new SearchRepository(db),
    new ContentRepository(db),
    embedder,
    env.SEARCH_SIMILARITY_FLOOR,
    env.REPEAT_SIMILARITY_FLOOR,
    env.REPEATS_ENABLED,
  );

const checked = <P, Q>(res: Response) => res.locals.validated as { params: P; query: Q };

/** `GET /search`, `GET /questions/:id/similar`, and `GET /questions/:id/repeats`. Mounted at /api/v1. */
export function createSearchRouter(
  db: Db,
  embedder: Embedder,
  httpMaxAgeSeconds = env.HTTP_CACHE_MAX_AGE_S,
  /** The content service, so `expand=assets` shares its caches. */
  contentService: ContentService = new ContentService(new ContentRepository(db), 0),
  /** Shared with the MCP endpoint; created here when omitted. */
  service: SearchService = createSearchService(db, embedder),
) {
  const router = Router();
  router.use(cacheControl(httpMaxAgeSeconds));

  // Search has its own, smaller rate limit to protect the question index.
  const searchLimiter = limiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.SEARCH_RATE_LIMIT_MAX,
    message: 'Too many searches. Slow down.',
  });

  router.get('/search', searchLimiter, validate({ query: searchQuery }), async (req, res) => {
    const { query } = checked<unknown, z.infer<typeof searchQuery>>(res);
    const { q, mode, page, limit, paper, subject, topic, year, type, marks, difficulty, expand, ...rest } = query;
    const result = await service.questions(
      q,
      {
        ...rest,
        papers: paper,
        subjects: subject,
        topics: topic,
        years: year,
        types: type,
        marksIn: marks,
        difficulty,
      },
      page,
      limit,
      mode,
      { includeDifficulty: wantsDifficulty(expand) },
    );
    const extra = wantsAssets(expand)
      ? { assets: publicAssets(req, await contentService.assetsOf(result.items)) }
      : undefined;
    ok(res, result.items, buildPageMeta({ page, limit }, result.meta.total), extra);
  });

  router.get(
    '/questions/:id/similar',
    searchLimiter,
    validate({ params: idParam, query: similarQuery }),
    async (_req, res) => {
      const { params, query } = checked<{ id: string }, z.infer<typeof similarQuery>>(res);
      ok(res, await service.similar(params.id, query.limit));
    },
  );

  router.get(
    '/questions/:id/repeats',
    searchLimiter,
    validate({ params: idParam, query: repeatsQuery }),
    async (_req, res) => {
      const { params, query } = checked<{ id: string }, z.infer<typeof repeatsQuery>>(res);
      if (!service.isRepeatsEnabled()) {
        res.setHeader('X-Feature-Enabled', 'false');
        ok(res, [], { enabled: false });
        return;
      }
      const items = await service.repeats(params.id, query.limit, {
        samePaper: query.samePaper,
        paper: query.paper,
      });
      res.setHeader('X-Feature-Enabled', 'true');
      ok(res, items, { enabled: true });
    },
  );

  return router;
}
