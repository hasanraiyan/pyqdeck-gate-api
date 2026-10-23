import { Router } from 'express';
import type { Db } from '@/db/db';
import { createContentRouter } from '@/modules/content/content.routes';
import { ContentRepository } from '@/modules/content/content.repository';
import { ContentService } from '@/modules/content/content.service';
import { providerEmbedder, type Embedder } from '@/modules/search/embeddings';
import { createSearchRouter } from '@/modules/search/search.routes';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { createAdminRouter } from '@/modules/admin/admin.routes';
import { EmbedJob } from '@/modules/search/embed-job';
import { createDocsRouter } from '@/modules/docs/docs.routes';
import { healthRouter } from '@/modules/health/health.routes';

/** Mounts every module under /api/v1. Add new module routers here. */
export type ApiRouter = Router & {
  /** Fills the read caches before the first student asks. Resolves even when it fails. */
  warm(): Promise<void>;
};

export function createApiRouter(
  getDb: () => Db,
  embedder: Embedder = providerEmbedder,
  options: {
    cacheTtlMs?: number;
    httpMaxAgeSeconds?: number;
    embedJob?: EmbedJob;
    adminToken?: string;
  } = {},
): ApiRouter {
  const apiRouter = Router();
  apiRouter.use('/health', healthRouter);
  apiRouter.use(createDocsRouter());
  // The database is only opened by the first query, so the app starts without one.
  const lazyDb: Db = {
    query: (text, params) => getDb().query(text, params),
    transaction: (fn) => getDb().transaction(fn),
  };
  // Also wakes a sleeping database, so a keep-warm ping can hit this one.
  apiRouter.get('/health/db', async (_req, res) => {
    await lazyDb.query('select 1');
    res.json({ data: { status: 'ok', database: 'ok' } });
  });
  // One content service for the whole API, so search, admin and the read routes share its caches.
  const contentService = new ContentService(
    new ContentRepository(lazyDb),
    options.cacheTtlMs ?? env.CONTENT_CACHE_TTL_MS,
  );
  const warm = async () => {
    try {
      await contentService.warm();
    } catch (err) {
      logger.warn({ err }, 'warming the content cache failed');
    }
  };
  const adminToken = options.adminToken ?? env.ADMIN_TOKEN;
  if (adminToken) {
    apiRouter.use(
      createAdminRouter(adminToken, options.embedJob ?? new EmbedJob(lazyDb, embedder), warm),
    );
  }
  apiRouter.use(createSearchRouter(lazyDb, embedder, options.httpMaxAgeSeconds, contentService));
  apiRouter.use(createContentRouter(lazyDb, { ...options, service: contentService }));
  return Object.assign(apiRouter, { warm });
}
