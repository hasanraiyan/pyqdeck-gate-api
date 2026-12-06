import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '@/common/errors/app-error';
import type { Db } from '@/db/db';
import { env } from '@/config/env';
import type { Tokens } from './tokens';

export type EmailPurpose = 'sign_in' | 'delete_account';

export async function sendEmailCode(
  db: Db,
  tokens: Tokens,
  email: string,
  purpose: EmailPurpose,
): Promise<void> {
  const key = env.AUTH_EMAIL_API_KEY;
  const from = env.AUTH_EMAIL_FROM;
  if (!key || !from) {
    throw new AppError(503, 'Email verification is unavailable', 'EMAIL_UNAVAILABLE');
  }

  const emailDigest = tokens.googleSubject('email:address', email);
  const id = randomUUID();
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const codeDigest = tokens.googleSubject('email:code', id + ':' + code);
  const result = await db.query(
    `INSERT INTO email_auth_codes (email_digest, purpose, id, code_digest, expires_at, sent_at, attempts_left)
     VALUES ($1, $2, $3, $4, now() + interval '10 minutes', now(), 5)
     ON CONFLICT (email_digest, purpose) DO UPDATE
     SET id = EXCLUDED.id, code_digest = EXCLUDED.code_digest,
         expires_at = EXCLUDED.expires_at, sent_at = EXCLUDED.sent_at, attempts_left = 5
     WHERE email_auth_codes.sent_at <= now() - interval '60 seconds'
     RETURNING id`,
    [emailDigest, purpose, id, codeDigest],
  );
  if (!result.rows.length) {
    throw new AppError(429, 'Wait one minute before requesting another code', 'EMAIL_COOLDOWN');
  }

  const action = purpose === 'sign_in' ? 'sign in' : 'delete your account';
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'PYQDeck verification code',
        text:
          'Use ' +
          code +
          ' to ' +
          action +
          ' in PYQDeck. It expires in 10 minutes. If you did not request it, ignore this email.',
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error('Email delivery rejected');
  } catch {
    await db.query('DELETE FROM email_auth_codes WHERE id = $1', [id]);
    throw new AppError(503, 'Could not send a verification code', 'EMAIL_UNAVAILABLE');
  }

  await db.query(
    `DELETE FROM email_auth_codes WHERE (email_digest, purpose) IN (
       SELECT email_digest, purpose FROM email_auth_codes WHERE expires_at < now() LIMIT 50
     )`,
  );
}

/** Call in a transaction. Return false so failed attempts still commit. */
export async function consumeEmailCode(
  db: Db,
  tokens: Tokens,
  email: string,
  purpose: EmailPurpose,
  code: string,
): Promise<boolean> {
  const emailDigest = tokens.googleSubject('email:address', email);
  const attempt = await db.query<{ id: string }>(
    `UPDATE email_auth_codes SET attempts_left = attempts_left - 1
     WHERE email_digest = $1 AND purpose = $2 AND expires_at > now() AND attempts_left > 0
     RETURNING id`,
    [emailDigest, purpose],
  );
  const row = attempt.rows[0];
  if (!row) return false;
  const result = await db.query(
    'DELETE FROM email_auth_codes WHERE id = $1 AND code_digest = $2 RETURNING id',
    [row.id, tokens.googleSubject('email:code', row.id + ':' + code)],
  );
  return result.rows.length > 0;
}
