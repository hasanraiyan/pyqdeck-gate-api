import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { AppError } from '@/common/errors/app-error';
import type { AuthConfig, ChallengePurpose, ClientType } from '@/modules/auth/types';

export const REFRESH_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const NONCE_PATTERN = /^([0-9]{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export class Tokens {
  readonly config: AuthConfig;
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  private readonly identityKey: Buffer;
  private readonly nonceKey: Buffer;

  constructor(config: AuthConfig) {
    this.config = config;
    const normalizedPem = config.jwtSigningKeyPem.replace(/\\n/g, '\n');
    this.privateKey = createPrivateKey({ key: normalizedPem, format: 'pem', type: 'pkcs8' });
    this.publicKey = createPublicKey(this.privateKey);
    const idKey = Buffer.from(config.identityKeyBase64, 'base64');
    if (idKey.length !== 32) {
      throw new Error('AUTH_IDENTITY_KEY must decode to 32 bytes');
    }
    this.identityKey = idKey;
    this.nonceKey = createHmac('sha256', this.identityKey)
      .update('pyqdeck:google:nonce:v1', 'utf8')
      .digest();
  }

  async signAccessToken(
    userId: string,
    sessionId: string,
    issuedAt: Date,
    expiresAt: Date,
  ): Promise<string> {
    const { SignJWT } = await import('jose');
    const iat = Math.floor(issuedAt.getTime() / 1000);
    const exp = Math.floor(expiresAt.getTime() / 1000);
    return new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
      .setIssuer(this.config.jwtIssuer)
      .setAudience(this.config.jwtAudience)
      .setSubject(userId)
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(exp)
      .setJti(randomUUID())
      .sign(this.privateKey);
  }

  async verifyAccessToken(token: string): Promise<{ userId: string; sessionId: string }> {
    if (!token || token.length > 2048) {
      throw AppError.unauthorized();
    }
    try {
      const { jwtVerify } = await import('jose');
      const { payload, protectedHeader } = await jwtVerify(token, this.publicKey, {
        algorithms: ['EdDSA'],
        issuer: this.config.jwtIssuer,
        audience: this.config.jwtAudience,
        typ: 'at+jwt',
        requiredClaims: ['iss', 'aud', 'sub', 'sid', 'iat', 'nbf', 'exp', 'jti'],
      });
      if (protectedHeader.crit !== undefined) {
        throw AppError.unauthorized();
      }
      const { sub, sid, jti, iat, nbf, exp } = payload;
      if (
        typeof sub !== 'string' ||
        typeof sid !== 'string' ||
        typeof jti !== 'string' ||
        !UUID_PATTERN.test(sub) ||
        !UUID_PATTERN.test(sid) ||
        !UUID_PATTERN.test(jti) ||
        typeof iat !== 'number' ||
        typeof nbf !== 'number' ||
        typeof exp !== 'number' ||
        !(iat <= nbf && nbf < exp && exp <= iat + this.config.accessSeconds)
      ) {
        throw AppError.unauthorized();
      }
      return { userId: sub, sessionId: sid };
    } catch {
      throw AppError.unauthorized();
    }
  }

  googleSubject(issuer: string, subject: string): Buffer {
    return createHmac('sha256', this.identityKey)
      .update(`pyqdeck:google:subject:v1\0${issuer}\0${subject}`, 'utf8')
      .digest();
  }

  private signChallenge(
    data: string,
    client: ClientType,
    purpose: ChallengePurpose,
    sessionId?: string,
  ): string {
    const message = `${client}\0${purpose}\0${sessionId ?? ''}\0${data}`;
    return createHmac('sha256', this.nonceKey).update(message, 'utf8').digest('base64url');
  }

  challenge(client: ClientType, purpose: ChallengePurpose, sessionId?: string): string {
    const ts = Math.floor(Date.now() / 1000);
    const rand = randomBytes(16).toString('base64url');
    const data = `${ts}.${rand}`;
    return `${data}.${this.signChallenge(data, client, purpose, sessionId)}`;
  }

  challengeExpiry(
    nonce: string,
    client: ClientType,
    purpose: ChallengePurpose,
    sessionId?: string,
  ): Date {
    const match = NONCE_PATTERN.exec(nonce);
    if (!match) throw AppError.unauthorized();
    const tsStr = match[1];
    const rand = match[2];
    const sig = match[3];
    if (!tsStr || !rand || !sig) throw AppError.unauthorized();
    const ts = Number(tsStr);
    const nowSec = Math.floor(Date.now() / 1000);
    const age = nowSec - ts;
    if (!Number.isFinite(age) || age < 0 || age >= this.config.challengeSeconds) {
      throw AppError.unauthorized();
    }
    const expected = this.signChallenge(`${tsStr}.${rand}`, client, purpose, sessionId);
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw AppError.unauthorized();
    }
    return new Date((ts + this.config.challengeSeconds) * 1000);
  }
}
