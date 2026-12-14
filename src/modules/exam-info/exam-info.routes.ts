import { Router } from 'express';
import { ok } from '@/common/http/respond';
import { ExamInfoQuerySchema } from '@/modules/exam-info/exam-info.schema';
import { ExamInfoService } from '@/modules/exam-info/exam-info.service';

/**
 * `GET /exam-info` — active GATE exam schedule, milestones, announcements,
 * and dynamic official links. Mounted under `/api/v1`.
 */
export function createExamInfoRouter(service = new ExamInfoService()) {
  const router = Router();

  router.get('/exam-info', (req, res) => {
    const query = ExamInfoQuerySchema.parse(req.query);
    const info = service.get(query.year);
    const etag = `"exam-info-${info.examYear}-${info.revision}"`;

    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('ETag', etag);

    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    ok(res, info);
  });

  return router;
}
