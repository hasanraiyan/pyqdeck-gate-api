import { rateLimit } from 'express-rate-limit';
import { AppError } from '@/common/errors/app-error';
import { clientKey } from '@/common/middlewares/client-ip';
import { env } from '@/config/env';

/**
 * Per-visitor rate limit. A refused request goes through the error handler, so it has the same
 * `{ error: { code, message, requestId } }` body as every other error, plus `Retry-After`.
 */
export function limiter(options: { windowMs: number; limit: number; message?: string }) {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: clientKey(env.TRUST_CLOUDFLARE_IP),
    handler: (_req, _res, next) =>
      next(new AppError(429, options.message ?? 'Too many requests. Slow down.', 'RATE_LIMITED')),
  });
}
