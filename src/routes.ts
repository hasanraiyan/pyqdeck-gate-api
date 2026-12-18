import { Router, type RequestHandler } from 'express';
import type { Db } from '@/db/db';
import { createContentRouter } from '@/modules/content/content.routes';
import { ContentRepository } from '@/modules/content/content.repository';
import { ContentService } from '@/modules/content/content.service';
import { providerEmbedder, type Embedder } from '@/modules/search/embeddings';
import { createMcpRouter } from '@/modules/mcp/mcp.routes';
import { createSearchRouter, createSearchService } from '@/modules/search/search.routes';
import type { SearchService } from '@/modules/search/search.service';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { createAdminRouter } from '@/modules/admin/admin.routes';
import { EmbedJob } from '@/modules/search/embed-job';
import { createAppConfigRouter } from '@/modules/app-config/app-config.routes';
import { createExamInfoRouter } from '@/modules/exam-info/exam-info.routes';
import { ClientVersionStore } from '@/common/metrics/client-version-store';
import { clientVersion } from '@/common/middlewares/client-version';
import { createDocsRouter } from '@/modules/docs/docs.routes';
import { healthRouter } from '@/modules/health/health.routes';
import { AuthService } from '@/modules/auth/auth.service';
import { createAuthRouter } from '@/modules/auth/auth.routes';
import { LiveGoogleVerifier } from '@/modules/auth/google';
import { Tokens } from '@/modules/auth/tokens';
import type { AuthConfig, GoogleVerifier } from '@/modules/auth/types';
import { createSyncRouter } from '@/modules/sync/sync.routes';
import { createCustomTestsRouter } from '@/modules/custom-tests/custom-tests.routes';

/** Mounts every module under /api/v1. Add new module routers here. */
export type ApiRouter = Router & {
  /** Fills the read caches before the first student asks. Resolves even when it fails. */
  warm(): Promise<void>;
  /** The public, read-only MCP endpoint. app.ts mounts it at /mcp. */
  mcp: RequestHandler;
  /** Writes the counted requests per app version to the database (FR-VER-05). */
  flushMetrics(): Promise<number>;
};

export function createApiRouter(
  getDb: () => Db,
  embedder: Embedder = providerEmbedder,
  options: {
    cacheTtlMs?: number;
    httpMaxAgeSeconds?: number;
    embedJob?: EmbedJob;
    adminToken?: string;
    metrics?: ClientVersionStore;
    searchService?: SearchService;
    authConfig?: AuthConfig | null;
    googleVerifier?: GoogleVerifier;
  } = {},
): ApiRouter {
  const apiRouter = Router();
  // Before the routes, so every app request is counted under the version it announced.
  const metrics = options.metrics ?? new ClientVersionStore();
  apiRouter.use(clientVersion(metrics));
  apiRouter.use('/health', healthRouter);
  apiRouter.use(createDocsRouter());
  // The database is only opened by the first query, so the app starts without one.
  const lazyDb: Db = {
    query: (text, params) => getDb().query(text, params),
    transaction: (fn) => getDb().transaction(fn),
  };
  // Also wakes a sleeping database, so a keep-warm ping can hit this one.
  apiRouter.get('/health/db', async (_req, res) => {
    await lazyDb.query('select 1');
    res.json({ data: { status: 'ok', database: 'ok' } });
  });
  // One content service for the whole API, so search, admin and the read routes share its caches.
  const contentService = new ContentService(
    new ContentRepository(lazyDb),
    options.cacheTtlMs ?? env.CONTENT_CACHE_TTL_MS,
  );
  const warm = async () => {
    try {
      await contentService.warm();
    } catch (err) {
      logger.warn({ err }, 'warming the content cache failed');
    }
  };
  const adminToken = options.adminToken ?? env.ADMIN_TOKEN;
  if (adminToken) {
    apiRouter.use(
      createAdminRouter(adminToken, options.embedJob ?? new EmbedJob(lazyDb, embedder), warm),
    );
  }
  const searchService = options.searchService ?? createSearchService(lazyDb, embedder);
  apiRouter.use(
    createSearchRouter(lazyDb, embedder, options.httpMaxAgeSeconds, contentService, searchService),
  );
  apiRouter.use(createContentRouter(lazyDb, { ...options, service: contentService }));
  apiRouter.use(createCustomTestsRouter(contentService));
  apiRouter.use(createAppConfigRouter(lazyDb));
  apiRouter.use(createExamInfoRouter());
  const resolvedAuthConfig: AuthConfig | null =
    options.authConfig !== undefined
      ? options.authConfig
      : env.AUTH_JWT_SIGNING_KEY && env.AUTH_IDENTITY_KEY
        ? {
            jwtSigningKeyPem: env.AUTH_JWT_SIGNING_KEY,
            identityKeyBase64: env.AUTH_IDENTITY_KEY,
            jwtIssuer: env.AUTH_JWT_ISSUER,
            jwtAudience: env.AUTH_JWT_AUDIENCE,
            googleAndroidAudiences: env.GOOGLE_ANDROID_AUDIENCES,
            googleAndroidClientIds: env.GOOGLE_ANDROID_CLIENT_IDS,
            googleDesktopClientId: env.GOOGLE_DESKTOP_CLIENT_ID,
            googleDesktopClientSecret: env.GOOGLE_DESKTOP_CLIENT_SECRET,
            accessSeconds: env.AUTH_ACCESS_SECONDS,
            refreshDays: env.AUTH_REFRESH_DAYS,
            challengeSeconds: env.AUTH_CHALLENGE_SECONDS,
          }
        : null;
  const authService = resolvedAuthConfig
    ? new AuthService(
        new Tokens(resolvedAuthConfig),
        options.googleVerifier ?? new LiveGoogleVerifier(resolvedAuthConfig),
      )
    : null;
  const getAuth = () => authService;
  apiRouter.use(createAuthRouter(lazyDb, getAuth));
  apiRouter.use(createSyncRouter(lazyDb, getAuth));
  const flushMetrics = () => metrics.flush(lazyDb);
  const mcp = createMcpRouter(contentService, searchService);
  return Object.assign(apiRouter, { warm, flushMetrics, mcp });
}
