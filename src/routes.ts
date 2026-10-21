import { Router } from 'express';
import { healthRouter } from './modules/health/health.routes';

/** Mounts every module under /api/v1. Add new module routers here. */
export const apiRouter = Router();

apiRouter.use('/health', healthRouter);
