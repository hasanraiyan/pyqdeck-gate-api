import pino from 'pino';
import { env } from '@/config/env';

/** Readable logs in development, only when the dev package is installed (a deployed image has none). */
function prettyAvailable() {
  try {
    require.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers.cookie'],
  transport:
    env.NODE_ENV === 'development' && prettyAvailable() ? { target: 'pino-pretty' } : undefined,
});
