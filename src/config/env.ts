import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  CORS_ORIGINS: z.string().default('*'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  /** Search embeds the query, so it has its own, smaller limit per window. */
  SEARCH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  /** Results less similar than this are dropped. Calibrate on the real corpus. */
  SEARCH_SIMILARITY_FLOOR: z.coerce.number().min(-1).max(1).default(0.2),
  /** Embedding provider (OpenAI-compatible). Search answers 503 without a key. */
  EMBEDDING_API_KEY: z.string().optional(),
  EMBEDDING_BASE_URL: z.string().default('https://gen.pollinations.ai/v1'),
  EMBEDDING_MODEL: z.string().default('openai-3-small'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(768),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === 'production';
