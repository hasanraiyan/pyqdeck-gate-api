import type { RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from '@/common/errors/app-error';

interface Schemas {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
}

/**
 * Validates body/query/params with zod and replaces them with the parsed
 * values. Parsed values are stored on `res.locals.validated` because
 * Express 5 makes `req.query` read-only.
 */
export const validate =
  (schemas: Schemas): RequestHandler =>
  (req, res, next) => {
    const validated: Record<string, unknown> = {};
    for (const key of ['body', 'query', 'params'] as const) {
      const schema = schemas[key];
      if (!schema) continue;
      const result = schema.safeParse(req[key]);
      if (!result.success) {
        next(AppError.badRequest('Validation failed', z.flattenError(result.error)));
        return;
      }
      validated[key] = result.data;
    }
    res.locals.validated = validated;
    next();
  };
