import type { RequestHandler } from 'express';
import { AppError } from '@/common/errors/app-error';

export const notFound: RequestHandler = (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.originalUrl} not found`));
};
