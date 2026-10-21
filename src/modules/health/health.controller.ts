import type { RequestHandler } from 'express';
import { healthService } from './health.service';

export const getHealth: RequestHandler = (_req, res) => {
  res.json(healthService.getStatus());
};
