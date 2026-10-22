import { Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { ok } from '@/common/http/respond';
import { cacheControl } from '@/common/middlewares/cache-control';
import { env } from '@/config/env';
import { validate } from '@/common/middlewares/validate';
import { buildPageMeta } from '@/common/utils/pagination';
import type { Db } from '@/db/db';
import { ContentRepository } from '@/modules/content/content.repository';
import {
  codeParam,
  idParam,
  questionsQuery,
  syllabusQuery,
} from '@/modules/content/content.schema';
import { ContentService } from '@/modules/content/content.service';

/** The values `validate(...)` stored for this request. */
function checked<P = Record<string, string>, Q = Record<string, never>>(res: Response) {
  return res.locals.validated as { params: P; query: Q };
}

/** Read-only content endpoints (SRS Appendix B). Mounted at /api/v1. */
export function createContentRouter(
  db: Db,
  options: { cacheTtlMs?: number; httpMaxAgeSeconds?: number } = {},
) {
  const service = new ContentService(
    new ContentRepository(db),
    options.cacheTtlMs ?? env.CONTENT_CACHE_TTL_MS,
  );
  const router = Router();
  router.use(cacheControl(options.httpMaxAgeSeconds ?? env.HTTP_CACHE_MAX_AGE_S));

  const listQuestions =
    (scope: 'all' | 'edition'): RequestHandler =>
    async (_req, res) => {
      const { query, params } = checked<{ id?: string }, z.infer<typeof questionsQuery>>(res);
      const { page, limit, paper, topic, ...rest } = query;
      const result = await service.questions(
        {
          ...rest,
          papers: paper,
          topics: topic,
          edition: scope === 'edition' ? params.id : rest.edition,
        },
        page,
        limit,
      );
      ok(res, result.items, buildPageMeta({ page, limit }, result.meta.total));
    };

  router.get('/papers', async (_req, res) => ok(res, await service.papers()));
  router.get('/papers/:code', validate({ params: codeParam }), async (_req, res) =>
    ok(res, await service.editions(checked(res).params.code!)),
  );
  router.get(
    '/papers/:code/syllabus/versions',
    validate({ params: codeParam }),
    async (_req, res) => ok(res, await service.syllabusVersions(checked(res).params.code!)),
  );
  router.get(
    '/papers/:code/syllabus',
    validate({ params: codeParam, query: syllabusQuery }),
    async (_req, res) => {
      const { params, query } = checked<{ code: string }, { version?: string }>(res);
      ok(res, await service.syllabus(params.code, query.version));
    },
  );

  router.get('/editions/:id', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.edition(checked(res).params.id!)),
  );
  router.get(
    '/editions/:id/questions',
    validate({ params: idParam, query: questionsQuery }),
    listQuestions('edition'),
  );
  router.get('/editions/:id/answer-key', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.answerKey(checked(res).params.id!)),
  );
  router.get('/editions/:id/documents', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.editionDocuments(checked(res).params.id!)),
  );
  router.get('/syllabus-versions/:id/documents', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.syllabusDocuments(checked(res).params.id!)),
  );

  router.get('/questions', validate({ query: questionsQuery }), listQuestions('all'));
  router.get('/questions/:id', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.question(checked(res).params.id!)),
  );
  router.get('/questions/:id/answer', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.answer(checked(res).params.id!)),
  );

  router.get('/assets/:id', validate({ params: idParam }), async (req, res) => {
    const asset = await service.asset(checked(res).params.id!);
    // A stored path like /static/x.svg is returned as a full address, built
    // from the address the app used to reach this server.
    const url = asset.url.startsWith('/')
      ? `${req.protocol}://${req.get('host')}${asset.url}`
      : asset.url;
    ok(res, { ...asset, url });
  });
  // Only redirects to the official site; the file is never stored or proxied.
  router.get('/documents/:id/download', validate({ params: idParam }), async (_req, res) => {
    res.redirect(302, await service.documentUrl(checked(res).params.id!));
  });

  return router;
}
