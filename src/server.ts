import { createApp } from '@/app';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { gracefulShutdown } from '@/common/http/graceful-shutdown';
import { closeDb, getDb, warmDb } from '@/db/db';
import { providerEmbedder } from '@/modules/search/embeddings';
import { EmbedJob, scheduleEmbedSync } from '@/modules/search/embed-job';
import { closeAgentMongo, isAgentMongoConfigured } from '@/modules/agent/core/agent.mongo';
import { initAgentTelemetry, shutdownAgentTelemetry } from '@/modules/agent/core/agent.telemetry';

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
