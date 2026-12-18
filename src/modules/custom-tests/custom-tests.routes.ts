import { Router, type Response } from 'express';
import { ok } from '@/common/http/respond';
import { cacheControl } from '@/common/middlewares/cache-control';
import { validate } from '@/common/middlewares/validate';
import { publicAssets } from '@/modules/content/content.routes';
import { wantsAssets } from '@/modules/content/content.schema';
import { ContentService } from '@/modules/content/content.service';
import {
  customTestPreviewBody,
  type CustomTestPreviewInput,
} from '@/modules/custom-tests/custom-tests.schema';
import { CustomTestsService } from '@/modules/custom-tests/custom-tests.service';

const checkedBody = (res: Response) =>
  (res.locals.validated as { body: CustomTestPreviewInput }).body;

/** Custom test preview endpoints (`FR-CST-BE-03`). Mounted at /api/v1. */
export function createCustomTestsRouter(contentService: ContentService) {
  const service = new CustomTestsService(contentService);
  const router = Router();
  router.use(cacheControl(0));

  router.post(
    '/custom-tests/preview',
    validate({ body: customTestPreviewBody }),
    async (req, res) => {
      const body = checkedBody(res);
      const data = await service.preview(body);
      const extra = wantsAssets(body.expand)
        ? {
            assets: publicAssets(
              req,
              await contentService.assetsOf(data.tests.flatMap((t) => t.questions)),
            ),
          }
        : undefined;
      ok(res, data, undefined, extra);
    },
  );

  return router;
}
