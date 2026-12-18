import { generateKeyPairSync, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import type { AuthConfig, GoogleIdentity, GoogleVerifier } from '@/modules/auth/types';
import { seededDb } from './test-db';

function makeAuthConfig(): AuthConfig {
  const { privateKey } = generateKeyPairSync('ed25519');
  return {
    jwtSigningKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    identityKeyBase64: randomBytes(32).toString('base64'),
    jwtIssuer: 'https://api.pyqdeck.test',
    jwtAudience: 'pyqdeck-gate-api',
    googleAndroidAudiences: ['test-web-client-id.apps.googleusercontent.com'],
    googleAndroidClientIds: ['test-android-client-id.apps.googleusercontent.com'],
    accessSeconds: 300,
    refreshDays: 30,
    challengeSeconds: 300,
  };
}

function makeFakeVerifier(): GoogleVerifier {
  return {
    async verify(idToken: string): Promise<GoogleIdentity> {
      // Test token format: "sub|nonce|email"
      const [sub = 'google-user-1', nonce = '', email = 'student@example.com'] = idToken.split('|');
      return {
        issuer: 'https://accounts.google.com',
        subject: sub,
        nonce,
        email,
        displayName: 'GATE Aspirant',
        pictureUrl: 'https://lh3.googleusercontent.com/a/avatar',
      };
    },
    async exchangeDesktopCode({ code }): Promise<string> {
      // Test code format passes the fake id_token directly through
      return code;
    },
  };
}

describe('Website-free Google auth & progress sync', () => {
  it('completes challenge, Google login, refresh rotation, replay revocation, sync, and deletion', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
      });

      // Rejects Origin header for native clients
      const badOrigin = await request(app)
        .post('/api/v1/auth/challenge')
        .set('Origin', 'https://evil.example')
        .send({ client: 'android' });
      expect(badOrigin.status).toBe(403);

      // 1. Challenge
      const chRes = await request(app).post('/api/v1/auth/challenge').send({ client: 'android' });
      expect(chRes.status).toBe(200);
      const nonce = chRes.body.data.nonce as string;
      expect(nonce).toBeTruthy();

      // 2. Google sign-in
      const loginRes = await request(app)
        .post('/api/v1/auth/google')
        .send({
          client: 'android',
          id_token: `sub-123|${nonce}|student@example.com`,
          device_label: 'Pixel 8',
        });
      expect(loginRes.status).toBe(200);
      const { access_token: at1, refresh_token: rt1, session_id: sid1 } = loginRes.body.data;
      expect(at1).toBeTypeOf('string');
      expect(rt1).toBeTypeOf('string');
      expect(sid1).toBeTypeOf('string');

      // Replaying the same nonce fails
      const replayNonce = await request(app)
        .post('/api/v1/auth/google')
        .send({ client: 'android', id_token: `sub-123|${nonce}|student@example.com` });
      expect(replayNonce.status).toBe(401);

      // 3. /me & /sessions
      const meRes = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${at1}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.email).toBe('student@example.com');

      const sessionsRes = await request(app)
        .get('/api/v1/sessions')
        .set('Authorization', `Bearer ${at1}`);
      expect(sessionsRes.status).toBe(200);
      expect(sessionsRes.body.data).toHaveLength(1);
      expect(sessionsRes.body.data[0].current).toBe(true);

      // 4. Push & pull progress
      const nowIso = new Date().toISOString();
      const pushRes = await request(app)
        .post('/api/v1/sync/push')
        .set('Authorization', `Bearer ${at1}`)
        .send({
          bookmarks: [
            { questionId: 'CS-2025-1', createdAt: nowIso, updatedAt: nowIso, deletedAt: null },
          ],
          reviewFlags: [
            {
              questionId: 'CS-2025-1',
              flagType: 'hard',
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          topicProgress: [{ topicId: 'cs-algo-dp', covered: true, updatedAt: nowIso }],
          attempts: [
            {
              clientAttemptId: 'att-uuid-1',
              questionId: 'CS-2025-1',
              paperCode: 'CS',
              responseJson: '{"choice":0}',
              correct: true,
              createdAt: nowIso,
            },
          ],
          examSessions: [
            {
              id: 'exam-1',
              editionId: 'CS-2025',
              paperCode: 'CS',
              startedAt: nowIso,
              durationMinutes: 180,
              state: 'scored',
              submittedAt: nowIso,
              score: 62.5,
              maxScore: 100,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          examResponses: [
            {
              sessionId: 'exam-1',
              questionId: 'CS-2025-1',
              responseJson: '{"choice":0}',
              markedForReview: false,
              secondsSpent: 45,
              updatedAt: nowIso,
            },
          ],
          preferences: {
            selectedPapersJson: '["CS"]',
            settingsJson: '{"themeMode":"dark"}',
            updatedAt: nowIso,
          },
        });
      expect(pushRes.status).toBe(200);
      expect(pushRes.body.data.accepted.attempts).toBe(1);

      const pullRes = await request(app)
        .get('/api/v1/sync/pull')
        .set('Authorization', `Bearer ${at1}`);
      expect(pullRes.status).toBe(200);
      expect(pullRes.body.data.bookmarks).toHaveLength(1);
      expect(pullRes.body.data.attempts).toHaveLength(1);
      expect(pullRes.body.data.examSessions).toHaveLength(1);
      expect(pullRes.body.data.preferences.selectedPapersJson).toBe('["CS"]');

      // A progress reset removes study data but leaves the account/session alive.
      const resetRes = await request(app)
        .delete('/api/v1/sync/progress')
        .set('Authorization', `Bearer ${at1}`);
      expect(resetRes.status).toBe(204);

      const resetMe = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${at1}`);
      expect(resetMe.status).toBe(200);
      const resetPull = await request(app)
        .get('/api/v1/sync/pull?attemptCursor=0')
        .set('Authorization', `Bearer ${at1}`);
      expect(resetPull.status).toBe(200);
      expect(resetPull.body.data.bookmarks).toEqual([]);
      expect(resetPull.body.data.reviewFlags).toEqual([]);
      expect(resetPull.body.data.topicProgress).toEqual([]);
      expect(resetPull.body.data.attempts).toEqual([]);
      expect(resetPull.body.data.examSessions).toEqual([]);
      expect(resetPull.body.data.examResponses).toEqual([]);
      expect(resetPull.body.data.preferences.selectedPapersJson).toBe('["CS"]');

      // Re-push the fixture so the existing account deletion checks below
      // continue to cover account deletion independently of progress reset.
      const restoreFixture = await request(app)
        .post('/api/v1/sync/push')
        .set('Authorization', `Bearer ${at1}`)
        .send({
          bookmarks: [
            { questionId: 'CS-2025-1', createdAt: nowIso, updatedAt: nowIso, deletedAt: null },
          ],
          reviewFlags: [
            { questionId: 'CS-2025-1', flagType: 'hard', createdAt: nowIso, updatedAt: nowIso, deletedAt: null },
          ],
          topicProgress: [{ topicId: 'cs-algo-dp', covered: true, updatedAt: nowIso }],
          attempts: [
            {
              clientAttemptId: 'att-uuid-restore',
              questionId: 'CS-2025-1',
              paperCode: 'CS',
              responseJson: '{"choice":0}',
              correct: true,
              createdAt: nowIso,
            },
          ],
          examSessions: [
            {
              id: 'exam-restore',
              editionId: 'CS-2025',
              paperCode: 'CS',
              startedAt: nowIso,
              durationMinutes: 180,
              state: 'scored',
              submittedAt: nowIso,
              score: 62.5,
              maxScore: 100,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
          examResponses: [
            {
              sessionId: 'exam-restore',
              questionId: 'CS-2025-1',
              responseJson: '{"choice":0}',
              markedForReview: false,
              secondsSpent: 45,
              updatedAt: nowIso,
            },
          ],
        });
      expect(restoreFixture.status).toBe(200);

      // 5. Refresh rotation & replay revocation
      const refRes = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ client: 'android', refresh_token: rt1 });
      expect(refRes.status).toBe(200);
      const { access_token: at2, refresh_token: rt2 } = refRes.body.data;
      expect(rt2).not.toBe(rt1);

      // Replaying rt1 revokes the session family
      const replayRef = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ client: 'android', refresh_token: rt1 });
      expect(replayRef.status).toBe(401);

      // Subsequent /me with at2 is now unauthorized because the session was revoked
      const revokedMe = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${at2}`);
      expect(revokedMe.status).toBe(401);

      // 6. Sign in again and delete account
      const ch2 = await request(app).post('/api/v1/auth/challenge').send({ client: 'android' });
      const login2 = await request(app)
        .post('/api/v1/auth/google')
        .send({ client: 'android', id_token: `sub-123|${ch2.body.data.nonce}|student@example.com` });
      expect(login2.status).toBe(200);
      const at3 = login2.body.data.access_token as string;

      // Sync still has the saved progress across re-login
      const pull2 = await request(app)
        .get('/api/v1/sync/pull')
        .set('Authorization', `Bearer ${at3}`);
      expect(pull2.status).toBe(200);
      expect(pull2.body.data.bookmarks).toHaveLength(1);

      const delCh = await request(app)
        .post('/api/v1/auth/deletion-challenge')
        .set('Authorization', `Bearer ${at3}`);
      expect(delCh.status).toBe(200);

      const delRes = await request(app)
        .delete('/api/v1/me')
        .set('Authorization', `Bearer ${at3}`)
        .send({ id_token: `sub-123|${delCh.body.data.nonce}|student@example.com` });
      expect(delRes.status).toBe(204);

      const afterDelMe = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${at3}`);
      expect(afterDelMe.status).toBe(401);
    } finally {
      await pg.close();
    }
  });

  it('supports desktop OAuth code exchange for sign-in, refresh, and deletion', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
      });

      const chRes = await request(app).post('/api/v1/auth/challenge').send({ client: 'desktop' });
      expect(chRes.status).toBe(200);
      const nonce = chRes.body.data.nonce as string;

      const codeVerifier = 'a'.repeat(43);
      const loginRes = await request(app)
        .post('/api/v1/auth/google/desktop-code')
        .send({
          code: `sub-win-1|${nonce}|win@example.com`,
          code_verifier: codeVerifier,
          redirect_uri: 'http://127.0.0.1:54321/callback',
          device_label: 'windows',
        });
      expect(loginRes.status).toBe(200);
      const at = loginRes.body.data.access_token as string;
      const rt = loginRes.body.data.refresh_token as string;

      const refRes = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ client: 'desktop', refresh_token: rt });
      expect(refRes.status).toBe(200);
      const at2 = refRes.body.data.access_token as string;

      const delCh = await request(app)
        .post('/api/v1/auth/deletion-challenge')
        .set('Authorization', `Bearer ${at2}`);
      expect(delCh.status).toBe(200);

      const delRes = await request(app)
        .delete('/api/v1/me')
        .set('Authorization', `Bearer ${at2}`)
        .send({
          code: `sub-win-1|${delCh.body.data.nonce}|win@example.com`,
          code_verifier: codeVerifier,
          redirect_uri: 'http://127.0.0.1:54321/callback',
        });
      expect(delRes.status).toBe(204);

      const afterDel = await request(app).get('/api/v1/me').set('Authorization', `Bearer ${at}`);
      expect(afterDel.status).toBe(401);
    } finally {
      await pg.close();
    }
  });

  it('supports email and password registration, login, refresh, and account deletion', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
      });

      const regRes = await request(app).post('/api/v1/auth/register').send({
        client: 'android',
        email: 'reviewer@pyqdeck.in',
        password: 'PlayStoreReviewPassword123!',
        display_name: 'Play Reviewer',
        device_label: 'pixel',
      });
      expect(regRes.status).toBe(200);
      const rt1 = regRes.body.data.refresh_token as string;

      const dupRes = await request(app).post('/api/v1/auth/register').send({
        client: 'android',
        email: 'REVIEWER@pyqdeck.in',
        password: 'AnotherPassword123!',
      });
      expect(dupRes.status).toBe(409);

      const badLogin = await request(app).post('/api/v1/auth/login').send({
        client: 'desktop',
        email: 'reviewer@pyqdeck.in',
        password: 'wrong-password',
      });
      expect(badLogin.status).toBe(401);

      const loginRes = await request(app).post('/api/v1/auth/login').send({
        client: 'desktop',
        email: 'reviewer@pyqdeck.in',
        password: 'PlayStoreReviewPassword123!',
        device_label: 'windows',
      });
      expect(loginRes.status).toBe(200);
      const atDesktop = loginRes.body.data.access_token as string;
      const rtDesktop = loginRes.body.data.refresh_token as string;

      const refDesktop = await request(app).post('/api/v1/auth/refresh').send({
        client: 'desktop',
        refresh_token: rtDesktop,
      });
      expect(refDesktop.status).toBe(200);

      const refAndroid = await request(app).post('/api/v1/auth/refresh').send({
        client: 'android',
        refresh_token: rt1,
      });
      expect(refAndroid.status).toBe(200);

      const badDel = await request(app)
        .delete('/api/v1/me')
        .set('Authorization', `Bearer ${atDesktop}`)
        .send({ password: 'wrong-password' });
      expect(badDel.status).toBe(401);

      const delRes = await request(app)
        .delete('/api/v1/me')
        .set('Authorization', `Bearer ${atDesktop}`)
        .send({ password: 'PlayStoreReviewPassword123!' });
      expect(delRes.status).toBe(204);
    } finally {
      await pg.close();
    }
  });

  it('links Google and email/password accounts by verified email and supports changing password', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
      });

      // 1. Register with email/password
      const regRes = await request(app).post('/api/v1/auth/register').send({
        client: 'android',
        email: 'linked@example.com',
        password: 'InitialPassword123!',
      });
      expect(regRes.status).toBe(200);
      const atEmail = regRes.body.data.access_token as string;
      const me1 = await request(app).get('/api/v1/me').set('Authorization', `Bearer ${atEmail}`);
      expect(me1.status).toBe(200);
      expect(me1.body.data.has_password).toBe(true);
      const userId = me1.body.data.id as string;

      // 2. Sign in with Google using the same verified email -> links to the same user id
      const chRes = await request(app).post('/api/v1/auth/challenge').send({ client: 'android' });
      const gRes = await request(app).post('/api/v1/auth/google').send({
        client: 'android',
        id_token: `google-sub-linked|${chRes.body.data.nonce}|linked@example.com`,
      });
      expect(gRes.status).toBe(200);
      const atGoogle = gRes.body.data.access_token as string;
      const me2 = await request(app).get('/api/v1/me').set('Authorization', `Bearer ${atGoogle}`);
      expect(me2.status).toBe(200);
      expect(me2.body.data.id).toBe(userId);
      expect(me2.body.data.has_password).toBe(true);

      // 3. Change password from Settings
      const badChange = await request(app)
        .post('/api/v1/auth/password')
        .set('Authorization', `Bearer ${atGoogle}`)
        .send({ current_password: 'wrong', new_password: 'NewPassword456!' });
      expect(badChange.status).toBe(401);

      const okChange = await request(app)
        .post('/api/v1/auth/password')
        .set('Authorization', `Bearer ${atGoogle}`)
        .send({ current_password: 'InitialPassword123!', new_password: 'NewPassword456!' });
      expect(okChange.status).toBe(204);

      // 4. Login with the new password -> same user id
      const loginNew = await request(app).post('/api/v1/auth/login').send({
        client: 'desktop',
        email: 'linked@example.com',
        password: 'NewPassword456!',
      });
      expect(loginNew.status).toBe(200);
      const me3 = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${loginNew.body.data.access_token}`);
      expect(me3.body.data.id).toBe(userId);
    } finally {
      await pg.close();
    }
  });

  it('allows web client with Origin header for challenge, Google login, and refresh', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
      });

      const origin = 'https://gate.pyqdeck.in';
      const chRes = await request(app)
        .post('/api/v1/auth/challenge')
        .set('Origin', origin)
        .send({ client: 'web' });
      expect(chRes.status).toBe(200);
      const nonce = chRes.body.data.nonce as string;

      const loginRes = await request(app)
        .post('/api/v1/auth/google')
        .set('Origin', origin)
        .send({
          client: 'web',
          id_token: `web-sub-1|${nonce}|web@pyqdeck.in`,
          device_label: 'Web',
        });
      expect(loginRes.status).toBe(200);

      const refRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Origin', origin)
        .send({
          client: 'web',
          refresh_token: loginRes.body.data.refresh_token as string,
        });
      expect(refRes.status).toBe(200);
    } finally {
      await pg.close();
    }
  });

  it('syncs late-arriving offline attempts with opt-in attemptCursor while keeping legacy pull unchanged', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
      });

      const chRes = await request(app).post('/api/v1/auth/challenge').send({ client: 'android' });
      expect(chRes.status).toBe(200);
      const loginRes = await request(app)
        .post('/api/v1/auth/google')
        .send({
          client: 'android',
          id_token: `sub-cursor-1|${chRes.body.data.nonce}|cursor@example.com`,
          device_label: 'Device B',
        });
      expect(loginRes.status).toBe(200);
      const token = loginRes.body.data.access_token as string;

      // Device B syncs at 10:00 before Device A's 09:00 offline attempt is pushed.
      const pullAt10 = await request(app)
        .get('/api/v1/sync/pull?attemptCursor=0')
        .set('Authorization', `Bearer ${token}`);
      expect(pullAt10.status).toBe(200);
      expect(pullAt10.body.data.attempts).toEqual([]);
      expect(pullAt10.body.data.attemptCursor).toBe(0);
      expect(pullAt10.body.data.attemptsHasMore).toBe(false);
      const t10 = pullAt10.body.data.serverTime as string;

      // Device A comes online at 11:00 and pushes its 09:00 offline attempt.
      const t09 = new Date(Date.parse(t10) - 60 * 60 * 1000).toISOString();
      const pushA = await request(app)
        .post('/api/v1/sync/push')
        .set('Authorization', `Bearer ${token}`)
        .send({
          attempts: [
            {
              clientAttemptId: 'att-offline-0900',
              questionId: 'CS-2025-1',
              paperCode: 'CS',
              responseJson: '{"choice":1}',
              correct: false,
              createdAt: t09,
            },
          ],
        });
      expect(pushA.status).toBe(200);

      // Legacy pull with since=t10 misses the 09:00 attempt and has no cursor fields.
      const legacyPull = await request(app)
        .get(`/api/v1/sync/pull?since=${encodeURIComponent(t10)}`)
        .set('Authorization', `Bearer ${token}`);
      expect(legacyPull.status).toBe(200);
      expect(legacyPull.body.data.attempts).toEqual([]);
      expect(legacyPull.body.data).not.toHaveProperty('attemptCursor');
      expect(legacyPull.body.data).not.toHaveProperty('attemptsHasMore');

      // Opt-in cursor pull with since=t10&attemptCursor=0 receives the 09:00 attempt once.
      const cursorPull1 = await request(app)
        .get(`/api/v1/sync/pull?since=${encodeURIComponent(t10)}&attemptCursor=0`)
        .set('Authorization', `Bearer ${token}`);
      expect(cursorPull1.status).toBe(200);
      expect(cursorPull1.body.data.attempts).toHaveLength(1);
      expect(cursorPull1.body.data.attempts[0].clientAttemptId).toBe('att-offline-0900');
      expect(cursorPull1.body.data.attempts[0].createdAt).toBe(t09);
      expect(cursorPull1.body.data.attemptCursor).toBe(1);
      expect(cursorPull1.body.data.attemptsHasMore).toBe(false);

      // Idempotent retry of the same attempt does not advance the cursor or duplicate rows.
      const retryPush = await request(app)
        .post('/api/v1/sync/push')
        .set('Authorization', `Bearer ${token}`)
        .send({
          attempts: [
            {
              clientAttemptId: 'att-offline-0900',
              questionId: 'CS-2025-1',
              paperCode: 'CS',
              responseJson: '{"choice":1}',
              correct: false,
              createdAt: t09,
            },
          ],
        });
      expect(retryPush.status).toBe(200);

      const cursorPullAfterRetry = await request(app)
        .get('/api/v1/sync/pull?attemptCursor=1')
        .set('Authorization', `Bearer ${token}`);
      expect(cursorPullAfterRetry.status).toBe(200);
      expect(cursorPullAfterRetry.body.data.attempts).toEqual([]);
      expect(cursorPullAfterRetry.body.data.attemptCursor).toBe(1);

      // Concurrent pushes serialize cleanly and paginate via attemptLimit.
      const [p1, p2] = await Promise.all([
        request(app)
          .post('/api/v1/sync/push')
          .set('Authorization', `Bearer ${token}`)
          .send({
            attempts: [
              {
                clientAttemptId: 'att-concurrent-1',
                questionId: 'CS-2025-2',
                paperCode: 'CS',
                responseJson: '{"choice":0}',
                correct: true,
                createdAt: t10,
              },
            ],
          }),
        request(app)
          .post('/api/v1/sync/push')
          .set('Authorization', `Bearer ${token}`)
          .send({
            attempts: [
              {
                clientAttemptId: 'att-concurrent-2',
                questionId: 'CS-2025-3',
                paperCode: 'CS',
                responseJson: '{"choice":2}',
                correct: true,
                createdAt: t10,
              },
            ],
          }),
      ]);
      expect(p1.status).toBe(200);
      expect(p2.status).toBe(200);

      const page1 = await request(app)
        .get('/api/v1/sync/pull?attemptCursor=1&attemptLimit=1')
        .set('Authorization', `Bearer ${token}`);
      expect(page1.status).toBe(200);
      expect(page1.body.data.attempts).toHaveLength(1);
      expect(page1.body.data.attemptCursor).toBe(2);
      expect(page1.body.data.attemptsHasMore).toBe(true);

      const page2 = await request(app)
        .get('/api/v1/sync/pull?attemptCursor=2&attemptLimit=1')
        .set('Authorization', `Bearer ${token}`);
      expect(page2.status).toBe(200);
      expect(page2.body.data.attempts).toHaveLength(1);
      expect(page2.body.data.attemptCursor).toBe(3);
      expect(page2.body.data.attemptsHasMore).toBe(false);

      const seenIds = new Set([
        page1.body.data.attempts[0].clientAttemptId,
        page2.body.data.attempts[0].clientAttemptId,
      ]);
      expect(seenIds).toEqual(new Set(['att-concurrent-1', 'att-concurrent-2']));
    } finally {
      await pg.close();
    }
  });

  it(
    'syncs custom sessions and revision items with includeCustom=true while isolating legacy pull',
    { timeout: 60_000 },
    async () => {
      const { pg, db } = await seededDb();
      try {
        const app = createApp({
          db,
          authConfig: makeAuthConfig(),
          googleVerifier: makeFakeVerifier(),
        });

        const chRes = await request(app).post('/api/v1/auth/challenge').send({ client: 'android' });
        const loginRes = await request(app)
          .post('/api/v1/auth/google')
          .send({
            client: 'android',
            id_token: `sub-custom-1|${chRes.body.data.nonce}|custom@example.com`,
            device_label: 'Custom Device',
          });
        const token = loginRes.body.data.access_token as string;
        const nowIso = new Date().toISOString();

        const pushRes = await request(app)
          .post('/api/v1/sync/push')
          .set('Authorization', `Bearer ${token}`)
          .send({
            examSessions: [
              {
                id: 'sess-ed-1',
                editionId: 'CS-2025',
                paperCode: 'CS',
                sessionType: 'edition',
                startedAt: nowIso,
                durationMinutes: 180,
                state: 'inProgress',
                updatedAt: nowIso,
              },
              {
                id: 'sess-custom-1',
                editionId: 'custom',
                paperCode: 'CS',
                sessionType: 'custom',
                title: 'CS Sprint #1',
                questionIdsJson: '["CS-2025-1","CS-2025-2"]',
                configJson: '{"count":2,"tests":1}',
                startedAt: nowIso,
                durationMinutes: 6,
                state: 'scored',
                submittedAt: nowIso,
                score: 3,
                maxScore: 4,
                updatedAt: nowIso,
              },
            ],
            examResponses: [
              {
                sessionId: 'sess-ed-1',
                questionId: 'CS-2025-1',
                responseJson: '{"choice":0}',
                markedForReview: false,
                secondsSpent: 20,
                updatedAt: nowIso,
              },
              {
                sessionId: 'sess-custom-1',
                questionId: 'CS-2025-2',
                responseJson: '{"choice":1}',
                markedForReview: true,
                secondsSpent: 35,
                updatedAt: nowIso,
              },
            ],
            revisionItems: [
              {
                questionId: 'CS-2025-1',
                dueAt: nowIso,
                intervalDays: 3,
                repetitions: 1,
                lastReviewedAt: nowIso,
                updatedAt: nowIso,
                deletedAt: null,
              },
            ],
          });
        expect(pushRes.status).toBe(200);
        expect(pushRes.body.data.accepted.examSessions).toBe(2);
        expect(pushRes.body.data.accepted.revisionItems).toBe(1);

        // Legacy pull (no includeCustom param) must hide custom sessions, their responses, and omit revisionItems.
        const legacyPull = await request(app)
          .get('/api/v1/sync/pull')
          .set('Authorization', `Bearer ${token}`);
        expect(legacyPull.status).toBe(200);
        expect(legacyPull.body.data.examSessions).toHaveLength(1);
        expect(legacyPull.body.data.examSessions[0].id).toBe('sess-ed-1');
        expect(legacyPull.body.data.examSessions[0]).not.toHaveProperty('sessionType');
        expect(legacyPull.body.data.examResponses).toHaveLength(1);
        expect(legacyPull.body.data.examResponses[0].sessionId).toBe('sess-ed-1');
        expect(legacyPull.body.data).not.toHaveProperty('revisionItems');

        // Opt-in pull returns custom sessions with metadata, responses, plus revisionItems.
        const customPull = await request(app)
          .get('/api/v1/sync/pull?includeCustom=true')
          .set('Authorization', `Bearer ${token}`);
        expect(customPull.status).toBe(200);
        expect(customPull.body.data.examSessions).toHaveLength(2);
        expect(customPull.body.data.examResponses).toHaveLength(2);
        const pulledCustom = customPull.body.data.examSessions.find(
          (s: { id: string }) => s.id === 'sess-custom-1',
        );
        expect(pulledCustom.sessionType).toBe('custom');
        expect(pulledCustom.title).toBe('CS Sprint #1');
        expect(pulledCustom.questionIdsJson).toBe('["CS-2025-1","CS-2025-2"]');
        expect(customPull.body.data.revisionItems).toHaveLength(1);
        expect(customPull.body.data.revisionItems[0].intervalDays).toBe(3);

        // Transitioning a session (e.g. ready -> inProgress on another device) updates startedAt.
        const laterIso = new Date(Date.now() + 60_000).toISOString();
        const startPush = await request(app)
          .post('/api/v1/sync/push')
          .set('Authorization', `Bearer ${token}`)
          .send({
            examSessions: [
              {
                id: 'sess-custom-1',
                editionId: 'custom',
                paperCode: 'CS',
                sessionType: 'custom',
                startedAt: laterIso,
                durationMinutes: 6,
                state: 'inProgress',
                updatedAt: laterIso,
              },
            ],
          });
        expect(startPush.status).toBe(200);
        const pullAfterStart = await request(app)
          .get('/api/v1/sync/pull?includeCustom=true')
          .set('Authorization', `Bearer ${token}`);
        const restartedCustom = pullAfterStart.body.data.examSessions.find(
          (s: { id: string }) => s.id === 'sess-custom-1',
        );
        expect(restartedCustom.state).toBe('inProgress');
        expect(restartedCustom.startedAt).toBe(laterIso);

        // Progress reset clears revisionItems too.
        const resetRes = await request(app)
          .delete('/api/v1/sync/progress')
          .set('Authorization', `Bearer ${token}`);
        expect(resetRes.status).toBe(204);

        const afterReset = await request(app)
          .get('/api/v1/sync/pull?includeCustom=true')
          .set('Authorization', `Bearer ${token}`);
        expect(afterReset.body.data.examSessions).toEqual([]);
        expect(afterReset.body.data.revisionItems).toEqual([]);
      } finally {
        await pg.close();
      }
    },
  );
});
