import type { Request, RequestHandler, Response } from 'express';
import { AppError } from '@/common/errors/app-error';
import type { Db } from '@/db/db';
import type { AuthService } from '@/modules/auth/auth.service';
import type { ClientType, Principal } from '@/modules/auth/types';

export function getPrincipal(res: Response): Principal {
  const principal = res.locals.principal as Principal | undefined;
  if (!principal) throw AppError.unauthorized();
  return principal;
}

export function checkNativeTransport(req: Request, client: ClientType): void {
  const origin = req.headers.origin;
  if (client !== 'web' && origin !== undefined) {
    throw AppError.forbidden('Origin header is not allowed for native clients');
  }
}

export function requireAuth(
  getAuth: () => AuthService | null,
  db: Db,
): RequestHandler {
  return async (req, res, next) => {
    const auth = getAuth();
    if (!auth) {
      next(new AppError(503, 'Authentication is not configured', 'AUTH_NOT_CONFIGURED'));
      return;
    }
    const header = req.headers.authorization;
    if (typeof header !== 'string') {
      next(AppError.unauthorized());
      return;
    }
    const spaceIdx = header.indexOf(' ');
    if (spaceIdx <= 0) {
      next(AppError.unauthorized());
      return;
    }
    const scheme = header.slice(0, spaceIdx).toLowerCase();
    const token = header.slice(spaceIdx + 1).trim();
    if (scheme !== 'bearer' || !token) {
      next(AppError.unauthorized());
      return;
    }
    try {
      res.locals.principal = await auth.authenticate(db, token);
      next();
    } catch (err) {
      next(err);
    }
  };
}
