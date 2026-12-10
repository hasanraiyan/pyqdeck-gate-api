import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '@/common/errors/app-error';
import { noContent, ok } from '@/common/http/respond';
import { limiter } from '@/common/middlewares/rate-limit';
import { validate } from '@/common/middlewares/validate';
import type { Db } from '@/db/db';
import {
  checkNativeTransport,
  getPrincipal,
  requireAuth,
} from '@/modules/auth/auth.middleware';
import type { AuthService } from '@/modules/auth/auth.service';
import type { ClientType } from '@/modules/auth/types';

const clientSchema = z.enum(['android', 'desktop', 'web']);

const challengeBodySchema = z.object({
  client: clientSchema.default('android'),
});

const googleLoginBodySchema = z.object({
  client: clientSchema.default('android'),
  id_token: z.string().min(1).max(8192),
  device_label: z.string().trim().min(1).max(120).optional(),
});

const desktopCodeBodySchema = z.object({
  code: z.string().min(1).max(2048),
  code_verifier: z.string().min(43).max(128),
  redirect_uri: z.string().url().max(512),
  device_label: z.string().trim().min(1).max(120).optional(),
});

const passwordRegisterBodySchema = z.object({
  client: clientSchema.default('android'),
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(128),
  display_name: z.string().trim().min(1).max(120).optional(),
  device_label: z.string().trim().min(1).max(120).optional(),
});

const passwordLoginBodySchema = z.object({
  client: clientSchema.default('android'),
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(128),
  device_label: z.string().trim().min(1).max(120).optional(),
});

const changePasswordBodySchema = z.object({
  current_password: z.string().min(1).max(128).optional(),
  new_password: z.string().min(8).max(128),
});

const refreshBodySchema = z.object({
  client: clientSchema.default('android'),
  refresh_token: z.string().min(1).max(256),
});

const deleteAccountBodySchema = z.union([
  z.object({
    id_token: z.string().min(1).max(8192),
  }),
  z.object({
    code: z.string().min(1).max(2048),
    code_verifier: z.string().min(43).max(128),
    redirect_uri: z.string().url().max(512),
  }),
  z.object({
    password: z.string().min(1).max(128),
  }),
]);

const sessionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const sessionParamsSchema = z.object({
  id: z.string().uuid(),
});

export function createAuthRouter(
  db: Db,
  getAuth: () => AuthService | null,
): Router {
  const router = Router();
  const authMiddleware = requireAuth(getAuth, db);

  const ensureAuth = (): AuthService => {
    const auth = getAuth();
    if (!auth) {
      throw new AppError(503, 'Authentication is not configured', 'AUTH_NOT_CONFIGURED');
    }
    return auth;
  };

  router.use('/auth', limiter({ windowMs: 60_000, limit: 30 }));
  router.use('/auth', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.post(
    '/auth/challenge',
    validate({ body: challengeBodySchema }),
    (req, res) => {
      const auth = ensureAuth();
      const { client } = res.locals.validated.body as { client: ClientType };
      checkNativeTransport(req, client);
      return ok(res, {
        nonce: auth.tokens.challenge(client, 'sign_in'),
        expires_in: auth.tokens.config.challengeSeconds,
      });
    },
  );

  router.post(
    '/auth/google',
    validate({ body: googleLoginBodySchema }),
    async (req, res) => {
      const auth = ensureAuth();
      const { client, id_token, device_label } = res.locals.validated.body as {
        client: ClientType;
        id_token: string;
        device_label?: string;
      };
      checkNativeTransport(req, client);
      const tokens = await auth.signIn(db, id_token, client, device_label ?? null);
      return ok(res, {
        session_id: tokens.sessionId,
        access_token: tokens.accessToken,
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
    },
  );

  router.post(
    '/auth/google/desktop-code',
    validate({ body: desktopCodeBodySchema }),
    async (req, res) => {
      const auth = ensureAuth();
      const { code, code_verifier, redirect_uri, device_label } = res.locals.validated.body as {
        code: string;
        code_verifier: string;
        redirect_uri: string;
        device_label?: string;
      };
      checkNativeTransport(req, 'desktop');
      const idToken = await auth.exchangeDesktopCode({
        code,
        codeVerifier: code_verifier,
        redirectUri: redirect_uri,
      });
      const tokens = await auth.signIn(db, idToken, 'desktop', device_label ?? null);
      return ok(res, {
        session_id: tokens.sessionId,
        access_token: tokens.accessToken,
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
    },
  );

  router.post(
    '/auth/register',
    validate({ body: passwordRegisterBodySchema }),
    async (req, res) => {
      const auth = ensureAuth();
      const { client, email, password, display_name, device_label } = res.locals.validated.body as {
        client: ClientType;
        email: string;
        password: string;
        display_name?: string;
        device_label?: string;
      };
      checkNativeTransport(req, client);
      const tokens = await auth.registerWithPassword(
        db,
        email,
        password,
        client,
        device_label ?? null,
        display_name ?? null,
      );
      return ok(res, {
        session_id: tokens.sessionId,
        access_token: tokens.accessToken,
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
    },
  );

  router.post(
    '/auth/login',
    validate({ body: passwordLoginBodySchema }),
    async (req, res) => {
      const auth = ensureAuth();
      const { client, email, password, device_label } = res.locals.validated.body as {
        client: ClientType;
        email: string;
        password: string;
        device_label?: string;
      };
      checkNativeTransport(req, client);
      const tokens = await auth.signInWithPassword(
        db,
        email,
        password,
        client,
        device_label ?? null,
      );
      return ok(res, {
        session_id: tokens.sessionId,
        access_token: tokens.accessToken,
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
    },
  );

  router.post(
    '/auth/refresh',
    validate({ body: refreshBodySchema }),
    async (req, res) => {
      const auth = ensureAuth();
      const { client, refresh_token } = res.locals.validated.body as {
        client: ClientType;
        refresh_token: string;
      };
      checkNativeTransport(req, client);
      const tokens = await auth.refresh(db, refresh_token, client);
      return ok(res, {
        session_id: tokens.sessionId,
        access_token: tokens.accessToken,
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
    },
  );

  router.post('/auth/logout', authMiddleware, async (req, res) => {
    const auth = ensureAuth();
    const principal = getPrincipal(res);
    checkNativeTransport(req, principal.session.client);
    await auth.revokeSession(db, principal.user.id, principal.session.id);
    return noContent(res);
  });

  router.post('/auth/deletion-challenge', authMiddleware, (req, res) => {
    const auth = ensureAuth();
    const principal = getPrincipal(res);
    checkNativeTransport(req, principal.session.client);
    return ok(res, {
      nonce: auth.tokens.challenge(principal.session.client, 'delete_account', principal.session.id),
      expires_in: auth.tokens.config.challengeSeconds,
    });
  });

  router.post(
    '/auth/password',
    authMiddleware,
    validate({ body: changePasswordBodySchema }),
    async (req, res) => {
      const auth = ensureAuth();
      const principal = getPrincipal(res);
      checkNativeTransport(req, principal.session.client);
      const { current_password, new_password } = res.locals.validated.body as {
        current_password?: string;
        new_password: string;
      };
      await auth.setOrChangePassword(db, principal.user.id, current_password, new_password);
      return noContent(res);
    },
  );

  router.get('/me', authMiddleware, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { user } = getPrincipal(res);
    return ok(res, {
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      picture_url: user.picture_url,
      has_password: Boolean(user.has_password),
      created_at: user.created_at,
    });
  });

  router.delete(
    '/me',
    authMiddleware,
    validate({ body: deleteAccountBodySchema }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = ensureAuth();
      const principal = getPrincipal(res);
      checkNativeTransport(req, principal.session.client);
      const body = res.locals.validated.body as
        | { id_token: string }
        | { code: string; code_verifier: string; redirect_uri: string }
        | { password: string };
      if ('password' in body) {
        await auth.deletePasswordAccount(db, principal.user.id, body.password);
        return noContent(res);
      }
      const idToken =
        'id_token' in body
          ? body.id_token
          : await auth.exchangeDesktopCode({
              code: body.code,
              codeVerifier: body.code_verifier,
              redirectUri: body.redirect_uri,
            });
      await auth.deleteAccount(
        db,
        principal.user.id,
        principal.session.id,
        principal.session.client,
        idToken,
      );
      return noContent(res);
    },
  );

  router.get(
    '/sessions',
    authMiddleware,
    validate({ query: sessionsQuerySchema }),
    async (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = ensureAuth();
      const principal = getPrincipal(res);
      const { limit, offset } = res.locals.validated.query as { limit: number; offset: number };
      const rows = await auth.listSessions(db, principal.user.id, limit, offset);
      return ok(
        res,
        rows.map((s) => ({
          id: s.id,
          client: s.client,
          device_label: s.device_label,
          created_at: s.created_at,
          last_activity_at: s.last_activity_at,
          expires_at: s.expires_at,
          revoked_at: s.revoked_at,
          current: s.id === principal.session.id,
        })),
      );
    },
  );

  router.delete(
    '/sessions/:id',
    authMiddleware,
    validate({ params: sessionParamsSchema }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const auth = ensureAuth();
      const principal = getPrincipal(res);
      checkNativeTransport(req, principal.session.client);
      const { id } = res.locals.validated.params as { id: string };
      const revoked = await auth.revokeSession(db, principal.user.id, id);
      if (!revoked) {
        throw AppError.notFound('Session not found');
      }
      return noContent(res);
    },
  );

  return router;
}
