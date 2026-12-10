import { AppError } from '@/common/errors/app-error';
import type {
  AuthConfig,
  ClientType,
  DesktopCodeExchangeParams,
  GoogleIdentity,
  GoogleVerifier,
} from '@/modules/auth/types';

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

function isLoopbackRedirectUri(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      Boolean(url.port) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

interface JwksPayload {
  keys: Record<string, unknown>[];
}

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_ISSUERS = [GOOGLE_ISSUER, 'accounts.google.com'];

function profileField(value: unknown, maxLen: number): string | null {
  if (typeof value === 'string' && value.length > 0 && value.length <= maxLen && !value.includes('\0')) {
    return value;
  }
  return null;
}

function sanitizePicture(value: unknown): string | null {
  const raw = profileField(value, 2048);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && url.hostname && !url.username) {
      return raw;
    }
  } catch {
    return null;
  }
  return null;
}

export class LiveGoogleVerifier implements GoogleVerifier {
  private jwks: JwksPayload | null = null;
  private expiresAtMs = 0;
  private nextFetchMs = 0;
  private inflight: Promise<JwksPayload> | null = null;

  constructor(private readonly config: AuthConfig) {}

  private async getJwks(kid: string): Promise<JwksPayload> {
    const now = Date.now();
    if (this.jwks && now < this.expiresAtMs) {
      return this.jwks;
    }
    if (now < this.nextFetchMs && this.jwks) {
      return this.jwks;
    }
    if (!this.inflight) {
      this.nextFetchMs = now + 10_000;
      this.inflight = this.fetchJwks().finally(() => {
        this.inflight = null;
      });
    }
    const loaded = await this.inflight;
    if (!kid) throw AppError.unauthorized();
    return loaded;
  }

  private async fetchJwks(): Promise<JwksPayload> {
    try {
      const res = await fetch(GOOGLE_JWKS_URL, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        throw new AppError(503, 'Identity provider unavailable', 'IDENTITY_UNAVAILABLE');
      }
      const text = await res.text();
      if (text.length > 65_536) {
        throw new AppError(503, 'Identity provider unavailable', 'IDENTITY_UNAVAILABLE');
      }
      const parsed = JSON.parse(text) as JwksPayload;
      if (!Array.isArray(parsed.keys) || parsed.keys.length === 0) {
        throw new AppError(503, 'Identity provider unavailable', 'IDENTITY_UNAVAILABLE');
      }
      const cacheControl = (res.headers.get('cache-control') ?? '').toLowerCase();
      const maxAgeMatch = /(?:^|,)\s*max-age=([0-9]{1,10})(?:,|$)/.exec(cacheControl);
      let maxAge = maxAgeMatch ? Math.min(Number(maxAgeMatch[1]), 86400) : 300;
      const age = Math.max(Number(res.headers.get('age') ?? '0') || 0, 0);
      if (cacheControl.includes('no-store') || cacheControl.includes('no-cache')) {
        maxAge = 0;
      }
      this.jwks = parsed;
      this.expiresAtMs = Date.now() + Math.max(0, maxAge - age) * 1000;
      return this.jwks;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(503, 'Identity provider unavailable', 'IDENTITY_UNAVAILABLE');
    }
  }

  async verify(idToken: string, client: ClientType): Promise<GoogleIdentity> {
    if (!idToken || idToken.length > 8192) {
      throw AppError.unauthorized();
    }
    const { createLocalJWKSet, decodeProtectedHeader, jwtVerify } = await import('jose');
    let kid: string;
    try {
      const header = decodeProtectedHeader(idToken);
      if (
        header.alg !== 'RS256' ||
        header.crit !== undefined ||
        typeof header.kid !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(header.kid)
      ) {
        throw AppError.unauthorized();
      }
      kid = header.kid;
    } catch {
      throw AppError.unauthorized();
    }

    const audiences =
      client === 'desktop'
        ? this.config.googleDesktopClientId
          ? [this.config.googleDesktopClientId]
          : []
        : this.config.googleAndroidAudiences;
    if (audiences.length === 0) {
      throw new AppError(503, 'Google audiences not configured', 'AUTH_NOT_CONFIGURED');
    }

    const jwksPayload = await this.getJwks(kid);
    const jwks = createLocalJWKSet(jwksPayload as never);
    try {
      const { payload } = await jwtVerify(idToken, jwks, {
        algorithms: ['RS256'],
        issuer: GOOGLE_ISSUERS,
        audience: audiences,
        requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce'],
      });

      const aud = payload.aud;
      const azp = payload.azp;
      if (typeof aud !== 'string') {
        throw AppError.unauthorized();
      }
      const presenter = typeof azp === 'string' ? azp : aud;
      const allowedPresenters = client === 'android' ? this.config.googleAndroidClientIds : [];
      if (presenter !== aud && !allowedPresenters.includes(presenter)) {
        throw AppError.unauthorized();
      }

      const { sub, nonce, iat, exp, nbf } = payload;
      if (
        typeof iat !== 'number' ||
        typeof exp !== 'number' ||
        !(iat < exp) ||
        (nbf !== undefined && typeof nbf !== 'number') ||
        typeof sub !== 'string' ||
        !/^[!-~]{1,255}$/.test(sub) ||
        typeof nonce !== 'string'
      ) {
        throw AppError.unauthorized();
      }

      const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
      return {
        issuer: GOOGLE_ISSUER,
        subject: sub,
        nonce,
        email: emailVerified ? profileField(payload.email, 320) : null,
        displayName: profileField(payload.name, 200),
        pictureUrl: sanitizePicture(payload.picture),
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw AppError.unauthorized();
    }
  }

  async exchangeDesktopCode(params: DesktopCodeExchangeParams): Promise<string> {
    const clientId = this.config.googleDesktopClientId;
    const clientSecret = this.config.googleDesktopClientSecret;
    if (!clientId || !clientSecret) {
      throw new AppError(503, 'Desktop Google sign-in is not configured', 'AUTH_NOT_CONFIGURED');
    }
    if (!isLoopbackRedirectUri(params.redirectUri)) {
      throw new AppError(400, 'Invalid desktop loopback redirect_uri', 'INVALID_REDIRECT_URI');
    }

    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      grant_type: 'authorization_code',
    });

    let res: Response;
    try {
      res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new AppError(503, 'Identity provider unavailable', 'IDENTITY_UNAVAILABLE');
    }

    if (!res.ok) {
      throw AppError.unauthorized();
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new AppError(503, 'Identity provider unavailable', 'IDENTITY_UNAVAILABLE');
    }

    const idToken =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>).id_token
        : undefined;
    if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 8192) {
      throw AppError.unauthorized();
    }
    return idToken;
  }
}
