import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { ok } from '@/common/http/respond';
import { cacheControl } from '@/common/middlewares/cache-control';
import { env } from '@/config/env';
import { validate } from '@/common/middlewares/validate';
import { buildPageMeta } from '@/common/utils/pagination';
import type { Db } from '@/db/db';
import { ContentRepository, type AssetRow } from '@/modules/content/content.repository';
import {
  batchAnswersQuery,
  batchQuestionsQuery,
  bootstrapQuery,
  codeParam,
  expandQuery,
  idParam,
  questionsQuery,
  syllabusQuery,
  wantsAssets,
  wantsDifficulty,
  wantsYears,
} from '@/modules/content/content.schema';
import { ContentService } from '@/modules/content/content.service';

/** The values `validate(...)` stored for this request. */
function checked<P = Record<string, string>, Q = Record<string, never>>(res: Response) {
  return res.locals.validated as { params: P; query: Q };
}

/**
 * A stored path like /static/x.svg is returned as a full address, built from the address the
 * app used to reach this server.
 */
export function publicUrl(req: Request, url: string) {
  return url.startsWith('/') ? `${req.protocol}://${req.get('host')}${url}` : url;
}

/** The `assets` map as sent to apps: every address is a full address. */
export function publicAssets(req: Request, assets: Record<string, AssetRow>) {
  return Object.fromEntries(
    Object.entries(assets).map(([id, a]) => [id, { ...a, url: publicUrl(req, a.url) }]),
  );
}

/** Read-only content endpoints (SRS Appendix B). Mounted at /api/v1. */
export function createContentRouter(
  db: Db,
  options: {
    cacheTtlMs?: number;
    httpMaxAgeSeconds?: number;
    /** Shared with the other routers; created here when omitted. */
    service?: ContentService;
  } = {},
) {
  const service =
    options.service ??
    new ContentService(new ContentRepository(db), options.cacheTtlMs ?? env.CONTENT_CACHE_TTL_MS);
  const router = Router();
  router.use(cacheControl(options.httpMaxAgeSeconds ?? env.HTTP_CACHE_MAX_AGE_S));
  // FR-API-05: every content answer says which version of the content it belongs to, so an app
  // can tell its stored copies are current without asking again. Never blocks an answer.
  router.use(async (_req, res, next) => {
    try {
      res.setHeader('X-Content-Version', await service.contentVersion());
    } catch {
      // The route reports the real problem (for example a database that is down).
    }
    next();
  });

  /** Extra keys for the body: the images of `items`, but only when the request asked for them. */
  const withAssets = async (req: Request, expand: string[] | undefined, items: unknown) =>
    wantsAssets(expand) ? { assets: publicAssets(req, await service.assetsOf(items)) } : undefined;

  const listQuestions =
    (scope: 'all' | 'edition'): RequestHandler =>
    async (req, res) => {
      const { query, params } = checked<{ id?: string }, z.infer<typeof questionsQuery>>(res);
      const { page, limit, paper, subject, topic, year, type, marks, expand, ...rest } = query;
      const result = await service.questions(
        {
          ...rest,
          papers: paper,
          subjects: subject,
          topics: topic,
          years: year,
          types: type,
          marksIn: marks,
          edition: scope === 'edition' ? params.id : rest.edition,
        },
        page,
        limit,
        { includeDifficulty: wantsDifficulty(expand) },
      );
      ok(
        res,
        result.items,
        buildPageMeta({ page, limit }, result.meta.total),
        await withAssets(req, expand, result.items),
      );
    };

  // ---- Added for fewer round trips. Old apps never call these; see docs/API-COMPAT.md. ----------

  // One answer for the first screens, instead of papers + editions + syllabus per paper.
  router.get('/bootstrap', validate({ query: bootstrapQuery }), async (_req, res) => {
    const { query } = checked<unknown, z.infer<typeof bootstrapQuery>>(res);
    ok(res, await service.bootstrap(query.papers, wantsYears(query.expand)));
  });

  // Lets an app check whether the content it stored on the device is still current.
  router.get('/content/version', async (_req, res) => {
    // Always asked again (cheap, and an ETag turns it into a 304): that is its whole purpose.
    res.setHeader('Cache-Control', 'no-cache');
    ok(res, { version: await service.contentVersion() });
  });

  // An edition with its documents, all questions and their images. Never carries answers.
  router.get('/editions/:id/bundle', validate({ params: idParam }), async (req, res) => {
    const bundle = await service.editionBundle(checked(res).params.id!);
    ok(res, { ...bundle, assets: publicAssets(req, bundle.assets) });
  });

  // Several questions in one request, for example the bookmarks.
  router.get('/batch/questions', validate({ query: batchQuestionsQuery }), async (req, res) => {
    const { query } = checked<unknown, z.infer<typeof batchQuestionsQuery>>(res);
    const items = await service.questionsByIds(query.ids, wantsDifficulty(query.expand));
    ok(res, items, undefined, await withAssets(req, query.expand, items));
  });

  // Several answers in one request, for practice. Asked for only when the student can see them.
  router.get('/batch/answers', validate({ query: batchAnswersQuery }), async (_req, res) => {
    const { query } = checked<unknown, z.infer<typeof batchAnswersQuery>>(res);
    ok(res, await service.answersByIds(query.ids));
  });

  router.get('/papers', async (_req, res) => ok(res, await service.papers()));
  router.get('/papers/:code/weightage', validate({ params: codeParam }), async (_req, res) =>
    ok(res, await service.weightage(checked(res).params.code!)),
  );
  const expandBreakdownQuery = z.object({ expand: z.literal('breakdown').optional() });
  router.get(
    '/papers/:code',
    validate({ params: codeParam, query: expandBreakdownQuery }),
    async (_req, res) => {
      const { params, query } = checked<{ code: string }, { expand?: string }>(res);
      ok(res, await service.editions(params.code, query.expand === 'breakdown'));
    },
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
      const { params, query } = checked<{ code: string }, z.infer<typeof syllabusQuery>>(res);
      ok(res, await service.syllabus(params.code, query.version, wantsYears(query.expand)));
    },
  );

  router.get(
    '/editions/:id',
    validate({ params: idParam, query: expandBreakdownQuery }),
    async (_req, res) => {
      const { params, query } = checked<{ id: string }, { expand?: string }>(res);
      ok(res, await service.edition(params.id, query.expand === 'breakdown'));
    },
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
  router.get(
    '/questions/:id',
    validate({ params: idParam, query: expandQuery }),
    async (req, res) => {
      const { query } = checked<unknown, z.infer<typeof expandQuery>>(res);
      const question = await service.question(
        checked(res).params.id!,
        wantsDifficulty(query.expand),
      );
      ok(res, question, undefined, await withAssets(req, query.expand, question));
    },
  );
  router.get('/questions/:id/answer', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.answer(checked(res).params.id!)),
  );
  router.get('/questions/:id/hints', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.hints(checked(res).params.id!)),
  );
  router.get('/questions/:id/solution', validate({ params: idParam }), async (_req, res) =>
    ok(res, await service.solution(checked(res).params.id!)),
  );

  router.get('/assets/:id', validate({ params: idParam }), async (req, res) => {
    const asset = await service.asset(checked(res).params.id!);
    ok(res, { ...asset, url: publicUrl(req, asset.url) });
  });
  // Only redirects to the official site; the file is never stored or proxied.
  router.get('/documents/:id/download', validate({ params: idParam }), async (_req, res) => {
    res.redirect(302, await service.documentUrl(checked(res).params.id!));
  });

  return router;
}
