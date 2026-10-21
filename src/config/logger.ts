import pino from 'pino';
import { env, isProduction } from '@/config/env';

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers.cookie'],
  transport: isProduction || env.NODE_ENV === 'test' ? undefined : { target: 'pino-pretty' },
});
