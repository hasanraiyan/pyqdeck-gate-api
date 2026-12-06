import { generateKeyPairSync, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '@/app';
import { env } from '@/config/env';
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
});


it('verifies email once and deletes synced accounts in-app and on the web', { timeout: 60_000 }, async () => {
  const { pg, db } = await seededDb();
  const previousKey = env.AUTH_EMAIL_API_KEY;
  const previousFrom = env.AUTH_EMAIL_FROM;
  env.AUTH_EMAIL_API_KEY = 'test-key';
  env.AUTH_EMAIL_FROM = 'test@example.com';
  const delivered: string[] = [];
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(url).toBe('https://api.resend.com/emails');
    const mail = JSON.parse(init?.body as string);
    expect(mail.to).toEqual(['student@example.com']);
    delivered.push(mail.text.match(/\b\d{6}\b/)[0]);
    return new Response(null, { status: 200 });
  });
  try {
    const app = createApp({ db, authConfig: makeAuthConfig(), googleVerifier: makeFakeVerifier() });
    const email = 'Student@example.com';
    const api = request(app);
    const auth = '/api/v1/auth';
    expect((await api.get('/static/delete-account.html')).status).toBe(200);
    expect((await api.post(auth + '/email/request').send({ email })).status).toBe(204);
    expect((await api.post(auth + '/email/request').send({ email })).status).toBe(429);
    const wrong = delivered[0] === '000000' ? '000001' : '000000';
    expect((await api.post(auth + '/email/verify').send({ email, code: wrong })).status).toBe(401);
    const login = await api.post(auth + '/email/verify').send({ email, code: delivered[0] });
    expect(login.status).toBe(200);
    const bearer = 'Bearer ' + login.body.data.access_token;
    const me = await api.get('/api/v1/me').set('Authorization', bearer);
    expect(me.body.data).toMatchObject({ email: 'student@example.com', auth_method: 'email' });
    expect((await api.post(auth + '/email/verify').send({ email, code: delivered[0] })).status).toBe(401);
    expect((await api.post(auth + '/account-deletion/request').send({ email })).status).toBe(204);
    expect((await api.delete('/api/v1/me').set('Authorization', bearer).send({ code: delivered[1] })).status).toBe(204);
    expect((await api.get('/api/v1/me').set('Authorization', bearer)).status).toBe(401);
    expect((await db.query('SELECT id FROM users')).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM device_sessions')).rows).toHaveLength(0);

    const challenge = await api.post(auth + '/challenge').send({ client: 'android' });
    const google = await api.post(auth + '/google').send({
      id_token: 'google-test|' + challenge.body.data.nonce + '|student@example.com',
    });
    expect(google.status).toBe(200);
    expect((await api.post(auth + '/account-deletion/request').send({ email })).status).toBe(204);
    expect((await api.post(auth + '/account-deletion/confirm').send({ email, code: delivered[2] })).status).toBe(204);
    expect((await db.query('SELECT id FROM users')).rows).toHaveLength(0);
  } finally {
    send.mockRestore();
    env.AUTH_EMAIL_API_KEY = previousKey;
    env.AUTH_EMAIL_FROM = previousFrom;
    await pg.close();
  }
});
