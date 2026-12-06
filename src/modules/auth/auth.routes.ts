import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '@/common/errors/app-error';
import { noContent, ok } from '@/common/http/respond';
import { limiter } from '@/common/middlewares/rate-limit';
import { validate } from '@/common/middlewares/validate';
import type { Db } from '@/db/db';
import { checkNativeTransport, getPrincipal, requireAuth } from '@/modules/auth/auth.middleware';
import { sendEmailCode } from './email';
import type { AuthService } from '@/modules/auth/auth.service';
import type { ClientType } from '@/modules/auth/types';

const emailSchema = z
  .string()
  .trim()
  .max(254)
  .email()
  .transform((email) => email.toLowerCase());
const codeSchema = z.string().regex(/^\d{6}$/);
const emailCodeSchema = z.object({ email: emailSchema, code: codeSchema });

const clientSchema = z.enum(['android', 'desktop']);

const challengeBodySchema = z.object({
  client: clientSchema.default('android'),
});

const googleLoginBodySchema = z.object({
  client: clientSchema.default('android'),
  id_token: z.string().min(1).max(8192),
  device_label: z.string().trim().min(1).max(120).optional(),
});

const refreshBodySchema = z.object({
  client: clientSchema.default('android'),
  refresh_token: z.string().min(1).max(256),
});

const deleteAccountBodySchema = z.union([
  z.object({ id_token: z.string().min(1).max(8192) }).strict(),
  z.object({ code: codeSchema }).strict(),
]);

const sessionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const sessionParamsSchema = z.object({
  id: z.string().uuid(),
});

export function createAuthRouter(db: Db, getAuth: () => AuthService | null): Router {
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

  router.post('/auth/challenge', validate({ body: challengeBodySchema }), (req, res) => {
    const auth = ensureAuth();
    const { client } = res.locals.validated.body as { client: ClientType };
    checkNativeTransport(req, client);
    return ok(res, {
      nonce: auth.tokens.challenge(client, 'sign_in'),
      expires_in: auth.tokens.config.challengeSeconds,
    });
  });

  router.post('/auth/google', validate({ body: googleLoginBodySchema }), async (req, res) => {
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
  });

  router.post(
    '/auth/email/request',
    validate({ body: z.object({ email: emailSchema }) }),
    async (req, res) => {
      checkNativeTransport(req, 'android');
      const { email } = res.locals.validated.body;
      await sendEmailCode(db, ensureAuth().tokens, email, 'sign_in');
      return noContent(res);
    },
  );

  router.post(
    '/auth/email/verify',
    validate({
      body: emailCodeSchema.extend({
        client: clientSchema.default('android'),
        device_label: z.string().trim().min(1).max(120).optional(),
      }),
    }),
    async (req, res) => {
      const { email, code, client, device_label } = res.locals.validated.body;
      checkNativeTransport(req, client);
      const tokens = await ensureAuth().signInWithEmail(
        db,
        email,
        code,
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
    '/auth/account-deletion/request',
    validate({ body: z.object({ email: emailSchema }) }),
    async (_req, res) => {
      const { email } = res.locals.validated.body;
      await sendEmailCode(db, ensureAuth().tokens, email, 'delete_account');
      return noContent(res);
    },
  );

  router.post(
    '/auth/account-deletion/confirm',
    validate({ body: emailCodeSchema }),
    async (_req, res) => {
      const { email, code } = res.locals.validated.body;
      await ensureAuth().deleteAccountsWithEmail(db, email, code);
      return noContent(res);
    },
  );

  router.post('/auth/refresh', validate({ body: refreshBodySchema }), async (req, res) => {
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
  });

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
      nonce: auth.tokens.challenge(
        principal.session.client,
        'delete_account',
        principal.session.id,
      ),
      expires_in: auth.tokens.config.challengeSeconds,
    });
  });

  router.get('/me', authMiddleware, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { user } = getPrincipal(res);
    return ok(res, {
      id: user.id,
      email: user.email,
      auth_method: user.issuer === 'email' ? 'email' : 'google',
      display_name: user.display_name,
      picture_url: user.picture_url,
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
      const body = res.locals.validated.body as z.infer<typeof deleteAccountBodySchema>;
      if ('code' in body) {
        if (principal.user.issuer !== 'email' || !principal.user.email) {
          throw AppError.unauthorized();
        }
        await auth.deleteAccountsWithEmail(
          db,
          principal.user.email.toLowerCase(),
          body.code,
          principal.user.id,
        );
        return noContent(res);
      }
      await auth.deleteAccount(
        db,
        principal.user.id,
        principal.session.id,
        principal.session.client,
        body.id_token,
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
