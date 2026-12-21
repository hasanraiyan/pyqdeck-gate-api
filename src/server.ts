import { createApp } from '@/app';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { gracefulShutdown } from '@/common/http/graceful-shutdown';
import { closeDb, getDb, warmDb } from '@/db/db';
import { providerEmbedder } from '@/modules/search/embeddings';
import { EmbedJob, scheduleEmbedSync } from '@/modules/search/embed-job';
import {
  configureAgentCore,
  initAgentTelemetry,
  shutdownAgentTelemetry,
} from '@hasanraiyan/agent-core';
import { closeAgentMongo, isAgentMongoConfigured } from '@hasanraiyan/agent-core/mongo';

configureAgentCore(
  {
    enabled: env.AGENT_ENABLED,
    provider: env.AGENT_PROVIDER,
    model: env.AGENT_MODEL,
    titleModel: env.AGENT_TITLE_MODEL,
    apiKey: env.AGENT_API_KEY,
    baseUrl: env.AGENT_BASE_URL,
    mongoUri: env.MONGODB_URI,
    mongoDbName: env.MONGODB_DB_NAME,
    eventTtlDays: env.AGENT_EVENT_TTL_DAYS,
    runTimeoutMs: env.AGENT_RUN_TIMEOUT_MS,
    maxConcurrentRuns: env.AGENT_MAX_CONCURRENT_RUNS,
    maxUserConcurrentRuns: env.AGENT_MAX_USER_CONCURRENT_RUNS,
    rateLimitMax: env.AGENT_RATE_LIMIT_MAX,
    sttProvider: env.AGENT_STT_PROVIDER,
    sttModel: env.AGENT_STT_MODEL,
    sttApiKey: env.AGENT_STT_API_KEY,
    sttBaseUrl: env.AGENT_STT_BASE_URL,
    sttMaxBytes: env.AGENT_STT_MAX_BYTES,
    otelServiceName: env.OTEL_SERVICE_NAME,
    otelOtlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelOtlpHeaders: env.OTEL_EXPORTER_OTLP_HEADERS,
    otelTracesSampleRate: env.OTEL_TRACES_SAMPLE_RATE,
    traceContent: env.AGENT_TRACE_CONTENT,
    langsmithTracing: env.LANGSMITH_TRACING,
    langsmithApiKey: env.LANGSMITH_API_KEY,
    langsmithProject: env.LANGSMITH_PROJECT,
  },
  logger,
);

// Initialize non-blocking OTel/OTLP + LangSmith status before creating app.
initAgentTelemetry();

// Routes and the scheduler share one job, so they never run two syncs at once.
const METRICS_FLUSH_MS = 5 * 60_000;

const embedJob = new EmbedJob(
  {
    query: (text, params) => getDb().query(text, params),
    transaction: (fn) => getDb().transaction(fn),
  },
  providerEmbedder,
);
const app = createApp({ embedJob });
const server = app.listen(env.PORT, () => {
  logger.info(`API listening on port ${env.PORT} (${env.NODE_ENV})`);
  warmDb(logger, env.DATABASE_KEEPALIVE_MINUTES);
  // Computes the syllabus counts now, so the first student does not wait for them.
  if (env.DATABASE_URL) {
    void app.warm().then(() => logger.info('content cache warmed'));
    // Request counts per app version go to the database every few minutes, never per request.
    setInterval(() => {
      app.flushMetrics().catch((err: unknown) => logger.warn({ err }, 'metrics flush failed'));
    }, METRICS_FLUSH_MS).unref();
  }
  if (env.AGENT_ENABLED && isAgentMongoConfigured()) {
    void app.agentRuntime
      .recoverStaleRuns()
      .catch((err: unknown) => logger.warn({ err }, 'stale agent run recovery failed'));
  }
  if (env.EMBED_ON_START || env.EMBED_INTERVAL_MINUTES > 0) {
    if (env.EMBEDDING_API_KEY) {
      scheduleEmbedSync(embedJob, {
        onStart: env.EMBED_ON_START,
        intervalMinutes: env.EMBED_INTERVAL_MINUTES,
      });
    } else {
      logger.warn('EMBED_ON_START / EMBED_INTERVAL_MINUTES set but EMBEDDING_API_KEY is missing');
    }
  }
});

// Proxies (Render, Cloudflare) reuse connections for about a minute. Node closes idle ones after
// 5 s by default, and a request sent on a connection that is just being closed shows up as a 502.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

const shutdown = gracefulShutdown({
  server,
  logger,
  onClose: async () => {
    // Do not lose the last minutes of counts on a deploy.
    if (env.DATABASE_URL) await app.flushMetrics().catch(() => undefined);
    await app.agentRuntime.shutdown().catch(() => undefined);
    await closeAgentMongo();
    await shutdownAgentTelemetry();
    await closeDb();
  },
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled rejection');
});
