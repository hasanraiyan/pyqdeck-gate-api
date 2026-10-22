import { Router } from 'express';
import type { Db } from '@/db/db';
import { createContentRouter } from '@/modules/content/content.routes';
import { providerEmbedder, type Embedder } from '@/modules/search/embeddings';
import { createSearchRouter } from '@/modules/search/search.routes';
import { env } from '@/config/env';
import { createAdminRouter } from '@/modules/admin/admin.routes';
import { EmbedJob } from '@/modules/search/embed-job';
import { createDocsRouter } from '@/modules/docs/docs.routes';
import { healthRouter } from '@/modules/health/health.routes';

/** Mounts every module under /api/v1. Add new module routers here. */
export function createApiRouter(
  getDb: () => Db,
  embedder: Embedder = providerEmbedder,
  options: {
    cacheTtlMs?: number;
    httpMaxAgeSeconds?: number;
    embedJob?: EmbedJob;
    adminToken?: string;
  } = {},
) {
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
  const adminToken = options.adminToken ?? env.ADMIN_TOKEN;
  if (adminToken) {
    apiRouter.use(
      createAdminRouter(adminToken, options.embedJob ?? new EmbedJob(lazyDb, embedder)),
    );
  }
  apiRouter.use(createSearchRouter(lazyDb, embedder, options.httpMaxAgeSeconds));
  apiRouter.use(createContentRouter(lazyDb, options));
  return apiRouter;
}
