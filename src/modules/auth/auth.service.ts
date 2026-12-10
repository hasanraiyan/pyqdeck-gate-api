import { randomUUID } from 'node:crypto';
import { AppError } from '@/common/errors/app-error';
import type { Db } from '@/db/db';
import { hashPassword, verifyPassword } from '@/modules/auth/password';
import {
  generateRefreshToken,
  REFRESH_PATTERN,
  sha256Digest,
  Tokens,
} from '@/modules/auth/tokens';
import type {
  ChallengePurpose,
  ClientType,
  DesktopCodeExchangeParams,
  DeviceSessionRecord,
  GoogleVerifier,
  Principal,
  TokenPair,
  UserRecord,
} from '@/modules/auth/types';

function isUsableSession(session: DeviceSessionRecord, now: Date): boolean {
  return session.revoked_at === null && new Date(session.expires_at) > now;
}

export class AuthService {
  constructor(
    readonly tokens: Tokens,
    private readonly google: GoogleVerifier,
  ) {}

  private async consumeChallenge(
    tx: Db,
    nonce: string,
    client: ClientType,
    purpose: ChallengePurpose,
    sessionId?: string,
  ): Promise<void> {
    const expiresAt = this.tokens.challengeExpiry(nonce, client, purpose, sessionId);
    const digest = sha256Digest(nonce);
    const inserted = await tx.query<{ nonce_digest: Buffer }>(
      `INSERT INTO used_challenges (nonce_digest, expires_at)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING
       RETURNING nonce_digest`,
      [digest, expiresAt],
    );
    const now = new Date();
    if (inserted.rows.length === 0 || expiresAt <= now) {
      throw AppError.unauthorized();
    }
    await tx.query(
      `DELETE FROM used_challenges
       WHERE nonce_digest IN (
         SELECT nonce_digest FROM used_challenges
         WHERE expires_at < $1
         ORDER BY expires_at ASC
         LIMIT 50
       )`,
      [new Date(now.getTime() - 60_000)],
    );
  }

  private async issueTokens(
    tx: Db,
    session: DeviceSessionRecord,
    now: Date,
  ): Promise<TokenPair> {
    const refreshToken = generateRefreshToken();
    const sessionExpiry = new Date(session.expires_at);
    const accessExpiryMs = Math.min(
      now.getTime() + this.tokens.config.accessSeconds * 1000,
      sessionExpiry.getTime(),
    );
    const expiresIn = Math.floor(accessExpiryMs / 1000) - Math.floor(now.getTime() / 1000);
    if (expiresIn <= 0) {
      throw AppError.unauthorized();
    }
    const accessExpiry = new Date(accessExpiryMs);
    await tx.query(
      `INSERT INTO refresh_credentials (token_digest, session_id, issued_at)
       VALUES ($1, $2, $3)`,
      [sha256Digest(refreshToken), session.id, now],
    );
    const accessToken = await this.tokens.signAccessToken(
      session.user_id,
      session.id,
      now,
      accessExpiry,
    );
    return {
      sessionId: session.id,
      accessToken,
      refreshToken,
      expiresIn,
      refreshExpiresAt: sessionExpiry,
    };
  }

  async exchangeDesktopCode(params: DesktopCodeExchangeParams): Promise<string> {
    if (!this.google.exchangeDesktopCode) {
      throw new AppError(503, 'Desktop Google sign-in is not configured', 'AUTH_NOT_CONFIGURED');
    }
    return this.google.exchangeDesktopCode(params);
  }

  async signIn(
    db: Db,
    idToken: string,
    client: ClientType,
    deviceLabel: string | null,
  ): Promise<TokenPair> {
    const identity = await this.google.verify(idToken, client);
    const subjectDigest = this.tokens.googleSubject(identity.issuer, identity.subject);

    return db.transaction(async (tx) => {
      await this.consumeChallenge(tx, identity.nonce, client, 'sign_in');
      const now = new Date();
      const existing = await tx.query<UserRecord>(
        `SELECT * FROM users WHERE issuer = $1 AND subject_digest = $2 FOR UPDATE`,
        [identity.issuer, subjectDigest],
      );

      let userId: string;
      if (existing.rows.length > 0) {
        const user = existing.rows[0]!;
        if (user.status !== 'active') {
          throw AppError.unauthorized();
        }
        userId = user.id;
        await tx.query(
          `UPDATE users
           SET email = COALESCE($2, email),
               display_name = COALESCE($3, display_name),
               picture_url = COALESCE($4, picture_url),
               updated_at = $5
           WHERE id = $1`,
          [userId, identity.email, identity.displayName, identity.pictureUrl, now],
        );
      } else {
        const byEmail = identity.email
          ? await tx.query<UserRecord>(
              `SELECT * FROM users WHERE lower(email) = lower($1) AND status = 'active' FOR UPDATE`,
              [identity.email],
            )
          : null;
        if (byEmail && byEmail.rows.length > 0) {
          const linked = byEmail.rows[0]!;
          userId = linked.id;
          await tx.query(
            `UPDATE users
             SET issuer = $2,
                 subject_digest = $3,
                 email = COALESCE($4, email),
                 display_name = COALESCE($5, display_name),
                 picture_url = COALESCE($6, picture_url),
                 updated_at = $7
             WHERE id = $1`,
            [
              userId,
              identity.issuer,
              subjectDigest,
              identity.email,
              identity.displayName,
              identity.pictureUrl,
              now,
            ],
          );
        } else {
          userId = randomUUID();
          await tx.query(
            `INSERT INTO users (id, issuer, subject_digest, email, display_name, picture_url, status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $7)`,
            [
              userId,
              identity.issuer,
              subjectDigest,
              identity.email,
              identity.displayName,
              identity.pictureUrl,
              now,
            ],
          );
        }
      }

      const tokens = await this.createSessionAndIssueTokens(tx, userId, client, deviceLabel, now);
      return tokens;
    });
  }

  private async createSessionAndIssueTokens(
    tx: Db,
    userId: string,
    client: ClientType,
    deviceLabel: string | null,
    now: Date,
  ): Promise<TokenPair> {
    const sessionId = randomUUID();
    const expiresAt = new Date(now.getTime() + this.tokens.config.refreshDays * 86_400_000);
    const sessionRes = await tx.query<DeviceSessionRecord>(
      `INSERT INTO device_sessions (id, user_id, client, device_label, created_at, last_activity_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $5, $6)
       RETURNING *`,
      [sessionId, userId, client, deviceLabel, now, expiresAt],
    );
    return this.issueTokens(tx, sessionRes.rows[0]!, now);
  }

  async registerWithPassword(
    db: Db,
    email: string,
    password: string,
    client: ClientType,
    deviceLabel: string | null,
    displayName?: string | null,
  ): Promise<TokenPair> {
    const normalizedEmail = email.trim().toLowerCase();
    const subjectDigest = this.tokens.googleSubject('password', normalizedEmail);
    const passwordHash = await hashPassword(password);

    return db.transaction(async (tx) => {
      const existing = await tx.query<{ id: string }>(
        `SELECT id FROM users WHERE lower(email) = lower($1) AND status = 'active' FOR UPDATE`,
        [normalizedEmail],
      );
      if (existing.rows.length > 0) {
        throw new AppError(
          409,
          'An account with this email already exists. Sign in with Google or your password.',
          'EMAIL_ALREADY_EXISTS',
        );
      }

      const now = new Date();
      const userId = randomUUID();
      await tx.query(
        `INSERT INTO users (id, issuer, subject_digest, email, display_name, password_hash, status, created_at, updated_at)
         VALUES ($1, 'password', $2, $3, $4, $5, 'active', $6, $6)`,
        [userId, subjectDigest, normalizedEmail, displayName?.trim() || null, passwordHash, now],
      );
      return this.createSessionAndIssueTokens(tx, userId, client, deviceLabel, now);
    });
  }

  async signInWithPassword(
    db: Db,
    email: string,
    password: string,
    client: ClientType,
    deviceLabel: string | null,
  ): Promise<TokenPair> {
    const normalizedEmail = email.trim().toLowerCase();

    return db.transaction(async (tx) => {
      const res = await tx.query<UserRecord>(
        `SELECT * FROM users WHERE lower(email) = lower($1) AND status = 'active' FOR UPDATE`,
        [normalizedEmail],
      );
      const user = res.rows[0];
      if (!user || !user.password_hash) {
        throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
      }
      const valid = await verifyPassword(password, user.password_hash);
      if (!valid) {
        throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
      }
      const now = new Date();
      return this.createSessionAndIssueTokens(tx, user.id, client, deviceLabel, now);
    });
  }

  async setOrChangePassword(
    db: Db,
    userId: string,
    currentPassword: string | undefined,
    newPassword: string,
  ): Promise<void> {
    const newHash = await hashPassword(newPassword);
    await db.transaction(async (tx) => {
      const res = await tx.query<UserRecord>(
        `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
        [userId],
      );
      const user = res.rows[0];
      if (!user || user.status !== 'active') {
        throw AppError.unauthorized();
      }
      if (user.password_hash) {
        if (!currentPassword || !(await verifyPassword(currentPassword, user.password_hash))) {
          throw new AppError(401, 'Current password is incorrect', 'INVALID_CREDENTIALS');
        }
      }
      await tx.query(
        `UPDATE users SET password_hash = $2, updated_at = $3 WHERE id = $1`,
        [userId, newHash, new Date()],
      );
    });
  }

  async refresh(db: Db, refreshToken: string, client: ClientType): Promise<TokenPair> {
    if (!REFRESH_PATTERN.test(refreshToken)) {
      throw AppError.unauthorized();
    }
    const tokenDigest = sha256Digest(refreshToken);

    const outcome = await db.transaction(
      async (tx): Promise<{ kind: 'ok'; tokens: TokenPair } | { kind: 'unauthorized' }> => {
        const ownerRes = await tx.query<{ user_id: string; session_id: string }>(
          `SELECT ds.user_id, rc.session_id
           FROM refresh_credentials rc
           JOIN device_sessions ds ON ds.id = rc.session_id
           WHERE rc.token_digest = $1`,
          [tokenDigest],
        );
        if (ownerRes.rows.length === 0) {
          return { kind: 'unauthorized' };
        }
        const { user_id: userId, session_id: sessionId } = ownerRes.rows[0]!;

        const userRes = await tx.query<UserRecord>(
          `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
          [userId],
        );
        const user = userRes.rows[0];
        if (!user || user.status !== 'active' || user.issuer === 'email') {
          return { kind: 'unauthorized' };
        }

        const sessionRes = await tx.query<DeviceSessionRecord>(
          `SELECT * FROM device_sessions WHERE id = $1 FOR UPDATE`,
          [sessionId],
        );
        const session = sessionRes.rows[0];
        const now = new Date();
        if (
          !session ||
          session.user_id !== user.id ||
          session.client !== client ||
          !isUsableSession(session, now)
        ) {
          return { kind: 'unauthorized' };
        }

        const credRes = await tx.query<{ used_at: Date | null }>(
          `SELECT used_at FROM refresh_credentials WHERE token_digest = $1`,
          [tokenDigest],
        );
        const cred = credRes.rows[0];
        if (!cred) {
          return { kind: 'unauthorized' };
        }

        // Replay of an already-rotated refresh credential revokes the whole session family.
        if (cred.used_at !== null) {
          await tx.query(
            `UPDATE device_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL`,
            [session.id, now],
          );
          return { kind: 'unauthorized' };
        }

        await tx.query(
          `UPDATE refresh_credentials SET used_at = $2 WHERE token_digest = $1`,
          [tokenDigest, now],
        );
        const updatedSessionRes = await tx.query<DeviceSessionRecord>(
          `UPDATE device_sessions SET last_activity_at = $2 WHERE id = $1 RETURNING *`,
          [session.id, now],
        );
        const tokens = await this.issueTokens(tx, updatedSessionRes.rows[0]!, now);
        return { kind: 'ok', tokens };
      },
    );

    if (outcome.kind === 'unauthorized') {
      throw AppError.unauthorized();
    }
    return outcome.tokens;
  }

  async authenticate(db: Db, accessToken: string): Promise<Principal> {
    const { userId, sessionId } = await this.tokens.verifyAccessToken(accessToken);
    const res = await db.query<{
      u_id: string;
      u_issuer: string;
      u_subject_digest: Buffer;
      u_email: string | null;
      u_display_name: string | null;
      u_picture_url: string | null;
      u_has_password: boolean;
      u_status: 'active' | 'suspended' | 'deleted';
      u_created_at: Date;
      u_updated_at: Date;
      s_id: string;
      s_user_id: string;
      s_client: ClientType;
      s_device_label: string | null;
      s_created_at: Date;
      s_last_activity_at: Date;
      s_expires_at: Date;
      s_revoked_at: Date | null;
    }>(
      `SELECT
         u.id AS u_id, u.issuer AS u_issuer, u.subject_digest AS u_subject_digest,
         u.email AS u_email, u.display_name AS u_display_name, u.picture_url AS u_picture_url,
         (u.password_hash IS NOT NULL) AS u_has_password,
         u.status AS u_status, u.created_at AS u_created_at, u.updated_at AS u_updated_at,
         s.id AS s_id, s.user_id AS s_user_id, s.client AS s_client, s.device_label AS s_device_label,
         s.created_at AS s_created_at, s.last_activity_at AS s_last_activity_at,
         s.expires_at AS s_expires_at, s.revoked_at AS s_revoked_at
       FROM users u
       JOIN device_sessions s ON s.user_id = u.id
       WHERE u.id = $1 AND s.id = $2`,
      [userId, sessionId],
    );
    if (res.rows.length === 0) {
      throw AppError.unauthorized();
    }
    const row = res.rows[0]!;
    const user: UserRecord = {
      id: row.u_id,
      issuer: row.u_issuer,
      subject_digest: row.u_subject_digest,
      email: row.u_email,
      display_name: row.u_display_name,
      picture_url: row.u_picture_url,
      has_password: row.u_has_password,
      status: row.u_status,
      created_at: row.u_created_at,
      updated_at: row.u_updated_at,
    };
    const session: DeviceSessionRecord = {
      id: row.s_id,
      user_id: row.s_user_id,
      client: row.s_client,
      device_label: row.s_device_label,
      created_at: row.s_created_at,
      last_activity_at: row.s_last_activity_at,
      expires_at: row.s_expires_at,
      revoked_at: row.s_revoked_at,
    };
    if (user.status !== 'active' || user.issuer === 'email' || !isUsableSession(session, new Date())) {
      throw AppError.unauthorized();
    }
    return { user, session };
  }

  async revokeSession(
    db: Db,
    userId: string,
    targetSessionId: string,
  ): Promise<boolean> {
    const now = new Date();
    const res = await db.query<{ id: string }>(
      `UPDATE device_sessions
       SET revoked_at = COALESCE(revoked_at, $3)
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [targetSessionId, userId, now],
    );
    return res.rows.length > 0;
  }

  async listSessions(
    db: Db,
    userId: string,
    limit: number,
    offset: number,
  ): Promise<DeviceSessionRecord[]> {
    const res = await db.query<DeviceSessionRecord>(
      `SELECT * FROM device_sessions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );
    return res.rows;
  }

  async deleteAccount(
    db: Db,
    userId: string,
    sessionId: string,
    client: ClientType,
    idToken: string,
  ): Promise<void> {
    const identity = await this.google.verify(idToken, client);
    const subjectDigest = this.tokens.googleSubject(identity.issuer, identity.subject);

    await db.transaction(async (tx) => {
      await this.consumeChallenge(tx, identity.nonce, client, 'delete_account', sessionId);
      const userRes = await tx.query<UserRecord>(
        `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
        [userId],
      );
      const user = userRes.rows[0];
      if (!user || user.status !== 'active') {
        throw AppError.unauthorized();
      }
      if (
        user.issuer !== identity.issuer ||
        !Buffer.from(user.subject_digest).equals(subjectDigest)
      ) {
        throw AppError.unauthorized();
      }

      await tx.query('DELETE FROM users WHERE id = $1', [userId]);
    });
  }

  async deletePasswordAccount(
    db: Db,
    userId: string,
    password: string,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const userRes = await tx.query<UserRecord>(
        `SELECT * FROM users WHERE id = $1 FOR UPDATE`,
        [userId],
      );
      const user = userRes.rows[0];
      if (!user || user.status !== 'active' || !user.password_hash) {
        throw AppError.unauthorized();
      }
      const valid = await verifyPassword(password, user.password_hash);
      if (!valid) {
        throw AppError.unauthorized();
      }
      await tx.query('DELETE FROM users WHERE id = $1', [userId]);
    });
  }
}
