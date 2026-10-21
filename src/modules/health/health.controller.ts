import type { RequestHandler } from 'express';
import { ok } from '@/common/http/respond';
import { healthService } from '@/modules/health/health.service';

export const getHealth: RequestHandler = (_req, res) => {
  ok(res, healthService.getStatus());
};
