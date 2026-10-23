import { timingSafeEqual } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { AppError } from '@/common/errors/app-error';
import { ok } from '@/common/http/respond';
import { clearAllCaches } from '@/modules/search/cache';
import type { EmbedJob } from '@/modules/search/embed-job';

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Operations for a scheduler or a deploy script. Without a token the router is not
 * mounted at all, so these paths answer 404 like any unknown route.
 */
export function createAdminRouter(
  token: string,
  job: EmbedJob,
  /** Runs after the caches were dropped, to fill them again in the background. */
  afterClear: () => Promise<void> = async () => {},
) {
  const router = Router();

  const authorize: RequestHandler = (req, _res, next) => {
    const given = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
    if (!given || !same(given, token)) {
      return next(new AppError(401, 'Missing or wrong admin token', 'UNAUTHORIZED'));
    }
    next();
  };
  router.use('/admin', authorize);

  // After "gate import" the server keeps old answers for up to the cache TTL; this drops them.
  router.post('/admin/cache/clear', (_req, res) => {
    const cleared = clearAllCaches();
    ok(res, { cleared });
    // After the answer, so the import script is not kept waiting for the database.
    void afterClear();
  });

  router.get('/admin/embed', (_req, res) => ok(res, job.status()));

  // Starts the sync in the background and answers at once: a sync can outlast a proxy timeout.
  router.post('/admin/embed', (_req, res) => {
    const alreadyRunning = job.status().running;
    job.runQuietly();
    res.status(202).json({ data: { started: !alreadyRunning, ...job.status() } });
  });

  return router;
}
