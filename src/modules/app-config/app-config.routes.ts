import { Router } from 'express';
import { ok } from '@/common/http/respond';
import type { Db } from '@/db/db';
import { AppConfigRepository } from '@/modules/app-config/app-config.repository';

/** `GET /app-config`: the update policy the app checks once per launch (FR-VER-07). Mounted at /api/v1. */
export function createAppConfigRouter(db: Db) {
  const repo = new AppConfigRepository(db);
  const router = Router();
  router.get('/app-config', async (_req, res) => {
    // A policy change should reach apps within a minute.
    res.setHeader('Cache-Control', 'public, max-age=60');
    ok(res, await repo.get());
  });
  return router;
}
