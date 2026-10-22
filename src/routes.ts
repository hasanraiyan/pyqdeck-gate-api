import { Router } from 'express';
import type { Db } from '@/db/db';
import { createContentRouter } from '@/modules/content/content.routes';
import { providerEmbedder, type Embedder } from '@/modules/search/embeddings';
import { createSearchRouter } from '@/modules/search/search.routes';
import { healthRouter } from '@/modules/health/health.routes';

/** Mounts every module under /api/v1. Add new module routers here. */
export function createApiRouter(getDb: () => Db, embedder: Embedder = providerEmbedder) {
  const apiRouter = Router();
  apiRouter.use('/health', healthRouter);
  // The database is only opened by the first query, so the app starts without one.
  const lazyDb: Db = {
    query: (text, params) => getDb().query(text, params),
    transaction: (fn) => getDb().transaction(fn),
  };
  apiRouter.use(createSearchRouter(lazyDb, embedder));
  apiRouter.use(createContentRouter(lazyDb));
  return apiRouter;
}
