import { Router } from 'express';
import { ok } from '@/common/http/respond';
import { validate } from '@/common/middlewares/validate';
import type { Db } from '@/db/db';
import { getPrincipal, requireAuth } from '@/modules/auth/auth.middleware';
import type { AuthService } from '@/modules/auth/auth.service';
import { pullQuerySchema, pushBodySchema, type PullQuery, type PushBody } from '@/modules/sync/sync.schema';
import { SyncService } from '@/modules/sync/sync.service';

export function createSyncRouter(
  db: Db,
  getAuth: () => AuthService | null,
): Router {
  const router = Router();
  const authMiddleware = requireAuth(getAuth, db);
  const syncService = new SyncService();

  router.use('/sync', authMiddleware, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.delete('/sync/progress', async (_req, res) => {
    const principal = getPrincipal(res);
    await syncService.resetProgress(db, principal.user.id);
    return res.status(204).end();
  });

  router.get(
    '/sync/pull',
    validate({ query: pullQuerySchema }),
    async (_req, res) => {
      const principal = getPrincipal(res);
      const { since, attemptCursor, attemptLimit, includeCustom } =
        res.locals.validated.query as PullQuery;
      const snapshot = await syncService.pull(db, principal.user.id, since, {
        attemptCursor,
        attemptLimit,
        includeCustom,
      });
      return ok(res, snapshot);
    },
  );

  router.post(
    '/sync/push',
    validate({ body: pushBodySchema }),
    async (_req, res) => {
      const principal = getPrincipal(res);
      const body = res.locals.validated.body as PushBody;
      const result = await syncService.push(db, principal.user.id, body);
      return ok(res, result);
    },
  );

  return router;
}
