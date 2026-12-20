import path from 'node:path';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { errorHandler } from '@/common/middlewares/error-handler';
import { notFound } from '@/common/middlewares/not-found';
import { limiter } from '@/common/middlewares/rate-limit';
import { closeOnShutdown } from '@/common/http/graceful-shutdown';
import { getDb, type Db } from '@/db/db';
import type { Embedder } from '@/modules/search/embeddings';
import { createApiRouter } from '@/routes';
import { mcpDomain } from '@/modules/mcp/mcp.host';
import { serverTiming } from '@/common/middlewares/server-timing';
import type { EmbedJob } from '@/modules/search/embed-job';
import type { SearchService } from '@/modules/search/search.service';
import { genRequestId } from '@/common/utils/request-id';
import type { AuthConfig, GoogleVerifier } from '@/modules/auth/types';
import type { AgentIntegrationOptions } from '@/routes';

/** `db` and `embedder` are injectable so tests run on an in-process Postgres with no provider. */
export function createApp(
  options: {
    db?: Db;
    embedder?: Embedder;
    cacheTtlMs?: number;
    httpMaxAgeSeconds?: number;
    staticMaxAgeSeconds?: number;
    /** Shared with the scheduler in server.ts; created on demand when omitted. */
    embedJob?: EmbedJob;
    adminToken?: string;
    /** Requests per window and visitor; defaults to RATE_LIMIT_MAX. */
    rateLimitMax?: number;
    /** Host that serves MCP; defaults to MCP_DOMAIN. */
    mcpDomain?: string;
    searchService?: SearchService;
    authConfig?: AuthConfig | null;
    googleVerifier?: GoogleVerifier;
    agent?: AgentIntegrationOptions;
  } = {},
) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(closeOnShutdown);
  app.use(serverTiming);
  app.use(pinoHttp({ logger, genReqId: genRequestId }));
  app.use(
    helmet({
      // Allow gate.pyqdeck.in (cross-origin web client) to load static images/assets.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(
    cors({
      origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',').map((o) => o.trim()),
      // The app names its build on every request (NFR-VER-06); a web build needs them allowed.
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Accept',
        'If-None-Match',
        'X-App-Version',
        'X-App-Build',
        'X-Inline-Assets',
        'Mcp-Session-Id',
        'Mcp-Protocol-Version',
        'Last-Event-ID',
      ],
      // Browser apps can only read these response headers when they are listed.
      exposedHeaders: [
        'X-Request-Id',
        'Retry-After',
        'RateLimit',
        'RateLimit-Policy',
        'Server-Timing',
        'X-Content-Version',
        'ETag',
        'X-Feature-Enabled',
      ],
    }),
  );
  app.use(
    compression({
      filter: (req, res) => {
        const accept = req.headers.accept;
        if (typeof accept === 'string' && accept.includes('text/event-stream')) return false;
        if (req.path.endsWith('/stream')) return false;
        return compression.filter(req, res);
      },
    }),
  );
  app.use((req, res, next) => {
    if (req.method === 'POST' && /^\/api\/v1\/agent\/threads\/[^/]+\/runs$/.test(req.path)) {
      return next();
    }
    return express.json({ limit: '1mb' })(req, res, next);
  });
  app.use(
    limiter({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: options.rateLimitMax ?? env.RATE_LIMIT_MAX,
    }),
  );

  // MCP on its own domain, when there is one. Before the other routes so that host serves only MCP.
  const mcpHost = options.mcpDomain ?? env.MCP_DOMAIN;
  const api = createApiRouter(() => options.db ?? getDb(), options.embedder, options);
  if (mcpHost) app.use(mcpDomain(mcpHost, api.mcp));

  // Images and other files that questions refer to by asset id.
  app.use(
    '/static',
    express.static(path.resolve(__dirname, '../public'), {
      maxAge: (options.staticMaxAgeSeconds ?? env.STATIC_CACHE_MAX_AGE_S) * 1000,
    }),
  );

  app.use('/api/v1', api);
  // Public and read-only, so it needs no token; the limiter above still applies. With a MCP domain
  // it is served there only.
  if (!mcpHost) app.all('/mcp', api.mcp);

  app.use(notFound);
  app.use(errorHandler);

  return Object.assign(app, {
    warm: api.warm,
    flushMetrics: api.flushMetrics,
    agentRuntime: api.agentRuntime,
  });
}
