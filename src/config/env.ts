import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  /** How long read endpoints keep an answer in memory. Content only changes on import; 0 disables. */
  CONTENT_CACHE_TTL_MS: z.coerce.number().int().min(0).default(1_800_000),
  /** `Cache-Control: max-age` sent on read endpoints, so apps and CDNs skip repeat requests. 0 disables. */
  HTTP_CACHE_MAX_AGE_S: z.coerce.number().int().min(0).default(300),
  /** `Cache-Control: max-age` of images under /static. Rename a file when its picture changes. */
  STATIC_CACHE_MAX_AGE_S: z.coerce.number().int().min(0).default(604_800),
  /** Bearer token for POST /api/v1/admin/*. Unset keeps the admin endpoints off (404). */
  ADMIN_TOKEN: z.string().min(16).optional(),
  /** Bring the search index up to date when the server starts (needs EMBEDDING_API_KEY). */
  EMBED_ON_START: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Repeat that sync every N minutes while the server is awake. 0 = off. */
  EMBED_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(0),
  /** While the server is awake, run `select 1` this often to keep the database warm. 0 = off. */
  DATABASE_KEEPALIVE_MINUTES: z.coerce.number().int().min(0).default(4),
  /**
   * Host that serves the MCP server, e.g. gate.mcp.pyqdeck.in. Set: that host answers MCP at / and
   * /mcp (and nothing else), and /mcp is off on every other host. Unset: /mcp works on any host.
   */
  MCP_DOMAIN: z
    .string()
    .optional()
    .transform(
      (v) =>
        v
          ?.trim()
          .toLowerCase()
          .replace(/^https?:\/\//, '')
          .replace(/[/:].*$/, '') || undefined,
    ),
  CORS_ORIGINS: z.string().default('*'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  /** Behind Cloudflare: count rate limits per `CF-Connecting-IP` (the real visitor) instead of the edge IP. */
  TRUST_CLOUDFLARE_IP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Search embeds the query, so it has its own, smaller limit per window. */
  SEARCH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  /** Results less similar than this are dropped. Calibrate on the real corpus. */
  SEARCH_SIMILARITY_FLOOR: z.coerce.number().min(-1).max(1).default(0.2),
  /** High similarity floor for repeated questions across years (0.9 catches literal repeats and close rephrasings). */
  REPEAT_SIMILARITY_FLOOR: z.coerce.number().min(-1).max(1).default(0.9),
  /** Feature flag: when false, the repeated questions feature is turned off gracefully (returns empty data). */
  REPEATS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Embedding provider (OpenAI-compatible). Search answers 503 without a key. */
  EMBEDDING_API_KEY: z.string().optional(),
  EMBEDDING_BASE_URL: z.string().default('https://gen.pollinations.ai/v1'),
  EMBEDDING_MODEL: z.string().default('openai-3-small'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(768),
  /** UploadThing token for uploading PDFs / assets. */
  UPLOADTHING_TOKEN: z
    .string()
    .optional()
    .transform((v) => v?.replace(/^['"]|['"]$/g, '').trim()),
  /** Optional website-free Google auth + cloud sync configuration. */
  AUTH_JWT_SIGNING_KEY: z.string().optional(),
  AUTH_IDENTITY_KEY: z.string().optional(),
  AUTH_JWT_ISSUER: z.string().default('https://api.pyqdeck.in'),
  AUTH_JWT_AUDIENCE: z.string().default('pyqdeck-gate-api'),
  GOOGLE_ANDROID_AUDIENCES: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  GOOGLE_ANDROID_CLIENT_IDS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  GOOGLE_DESKTOP_CLIENT_ID: z.string().trim().optional(),
  GOOGLE_DESKTOP_CLIENT_SECRET: z.string().trim().optional(),
  AUTH_ACCESS_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  AUTH_REFRESH_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  AUTH_CHALLENGE_SECONDS: z.coerce.number().int().min(60).max(600).default(300),
  /** Core Agent Server (Layer 1). Disabled unless AGENT_ENABLED=true. */
  AGENT_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** MongoDB connection string for chatbot threads, runs, replay events, and LangGraph checkpoints. */
  MONGODB_URI: z.string().trim().optional(),
  MONGODB_DB_NAME: z.string().trim().default('pyqdeck_agent'),
  /** LLM provider resolver for agent.factory.ts. */
  AGENT_PROVIDER: z.enum(['openai', 'google_genai', 'anthropic']).default('openai'),
  AGENT_MODEL: z.string().trim().default('gpt-4o-mini'),
  /** Optional lightweight model override for background thread title generation. */
  AGENT_TITLE_MODEL: z.string().trim().optional(),
  AGENT_API_KEY: z.string().trim().optional(),
  /** Optional base URL for OpenAI-compatible gateways (used when AGENT_PROVIDER=openai). */
  AGENT_BASE_URL: z.string().trim().optional(),
  AGENT_RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  AGENT_MAX_CONCURRENT_RUNS: z.coerce.number().int().positive().default(5),
  AGENT_MAX_USER_CONCURRENT_RUNS: z.coerce.number().int().positive().default(2),
  AGENT_EVENT_TTL_DAYS: z.coerce.number().int().positive().default(14),
  AGENT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  /** Configurable backend Speech-to-Text for POST /api/v1/agent/transcribe. */
  AGENT_STT_PROVIDER: z.enum(['openai', 'google_genai']).default('openai'),
  AGENT_STT_MODEL: z.string().trim().default('whisper-1'),
  AGENT_STT_API_KEY: z.string().trim().optional(),
  AGENT_STT_BASE_URL: z.string().trim().optional(),
  AGENT_STT_MAX_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
  /** Non-blocking observability: OTel/OTLP + optional native LangSmith (no-op when unset). */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().trim().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().trim().optional(),
  OTEL_SERVICE_NAME: z.string().trim().default('pyqdeck-gate-api'),
  OTEL_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
  AGENT_TRACE_CONTENT: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  LANGSMITH_TRACING: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  LANGSMITH_API_KEY: z.string().trim().optional(),
  LANGSMITH_PROJECT: z.string().trim().optional(),
  LANGSMITH_ENDPOINT: z.string().trim().optional(),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === 'production';
