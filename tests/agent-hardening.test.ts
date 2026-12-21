import { generateKeyPairSync, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import {
  askUserQuestionInputSchema,
  validateInteractionAnswers,
} from '@/modules/agent/core/agent.ask-user';
import { createMemoryCheckpointer } from '@/modules/agent/core/agent.checkpointer';
import { redactArgsPreview } from '@/modules/agent/core/agent.hitl';
import { applyJsonPatch } from '@/modules/agent/core/agent.patch';
import { AgentRegistry } from '@/modules/agent/core/agent.registry';
import { InMemoryAgentRepository } from '@/modules/agent/core/agent.repository';
import { computeTitleCacheHash } from '@/modules/agent/core/agent.runner';
import type { AgentDefinition, StoredAgUiEvent } from '@/modules/agent/core/agent.types';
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
      const [sub = 'u1', nonce = '', email = 'u1@example.com'] = idToken.split('|');
      return {
        issuer: 'https://accounts.google.com',
        subject: sub,
        nonce,
        email,
        displayName: 'Test User',
        pictureUrl: null,
      };
    },
  };
}

async function signIn(app: ReturnType<typeof createApp>, sub: string, email: string) {
  const ch = await request(app).post('/api/v1/auth/challenge').send({ client: 'android' });
  const nonce = ch.body.data.nonce as string;
  const res = await request(app)
    .post('/api/v1/auth/google')
    .send({ client: 'android', id_token: `${sub}|${nonce}|${email}`, device_label: 'Test' });
  return { accessToken: res.body.data.access_token as string };
}

function parseSseFrames(raw: string): Array<{ id: number; data: Record<string, unknown> }> {
  const frames: Array<{ id: number; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let id = 0;
    let dataLine = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('id:')) id = Number.parseInt(line.slice(3).trim(), 10);
      if (line.startsWith('data:')) dataLine = line.slice(5).trim();
    }
    if (dataLine) frames.push({ id, data: JSON.parse(dataLine) as Record<string, unknown> });
  }
  return frames;
}

describe('Agent Core Hardening (#12), HITL (#13), and Ask User Question (#14)', () => {
  it('patches canonical state safely and rejects prototype pollution', () => {
    const next = applyJsonPatch({ counter: 0, nested: { a: 1 } }, [
      { op: 'replace', path: '/counter', value: 1 },
      { op: 'add', path: '/nested/b', value: 2 },
      { op: 'remove', path: '/nested/a' },
    ]);
    expect(next).toEqual({ counter: 1, nested: { b: 2 } });
    expect(() =>
      applyJsonPatch({}, [{ op: 'add', path: '/__proto__/polluted', value: true }]),
    ).toThrow(/Forbidden/);
  });

  it('redacts secrets from HITL argsPreview', () => {
    expect(
      redactArgsPreview({
        target: 'progress',
        apiKey: 'sk-secret',
        nested: { password: '123', token: 'abc', ok: 'yes' },
      }),
    ).toEqual({
      target: 'progress',
      apiKey: '[REDACTED]',
      nested: { password: '[REDACTED]', token: '[REDACTED]', ok: 'yes' },
    });
  });

  it(
    'verifies #12 state deltas, retryable flush, atomic claim, TTL gap, #13 HITL approvals, and #14 ask_user_question end-to-end',
    { timeout: 60_000 },
    async () => {
      const { pg, db } = await seededDb();
      try {
        // Inject one transient failure in appendEvents to prove retry logic (#12)
        const repo = new InMemoryAgentRepository();
        const origAppend = repo.appendEvents.bind(repo);
        let failedOnce = false;
        repo.appendEvents = async (events: StoredAgUiEvent[]) => {
          if (!failedOnce && events.some((e) => e.event.type === 'TEXT_MESSAGE_CONTENT')) {
            failedOnce = true;
            throw new Error('TRANSIENT_MONGO_ERROR');
          }
          return origAppend(events);
        };

        const registry = new AgentRegistry();
        const stateAgent: AgentDefinition = {
          id: 'state-test',
          name: 'State Test',
          allowedModes: ['default'],
          defaultMode: 'default',
          systemPrompt: () => 'State test',
          buildTools: () => [],
          async runCustom({ ctx }, cb) {
            await ctx.emitStateDelta([{ op: 'replace', path: '/counter', value: 42 }]);
            await cb.onTextDelta('Patched!', 'm1');
          },
        };
        const hitlAgent: AgentDefinition = {
          id: 'hitl-test',
          name: 'HITL Test',
          allowedModes: ['default'],
          defaultMode: 'default',
          systemPrompt: () => 'HITL test',
          buildTools: () => [],
          async runCustom({ resume }, cb) {
            if (!resume) {
              return {
                interrupts: [
                  {
                    id: 'int_apr_1',
                    kind: 'approval',
                    payload: {
                      toolName: 'delete_progress',
                      description: 'Delete saved progress',
                      args: { scope: 'CS', apiKey: 'top-secret' },
                      allowedDecisions: ['approve', 'reject'],
                    },
                  },
                ],
              };
            }
            const r = resume as { decisions: Array<{ type: string }> };
            await cb.onTextDelta(`Resumed with ${r.decisions[0]?.type}`, 'm_apr');
          },
        };
        const askAgent: AgentDefinition = {
          id: 'ask-test',
          name: 'Ask Test',
          allowedModes: ['default'],
          defaultMode: 'default',
          systemPrompt: () => 'Ask test',
          buildTools: () => [],
          async runCustom({ resume }, cb) {
            if (!resume) {
              return {
                interrupts: [
                  {
                    id: 'int_q_1',
                    kind: 'ask_user_question',
                    payload: {
                      title: 'Preferences',
                      questions: [
                        {
                          id: 'goal',
                          question: 'Pick a target',
                          type: 'single_select',
                          options: [
                            { label: 'Speed', value: 'speed' },
                            { label: 'Depth', value: 'depth' },
                          ],
                          required: true,
                          allowCustomAnswer: false,
                        },
                      ],
                    },
                  },
                ],
              };
            }
            const r = resume as { answers: { goal: string } };
            await cb.onTextDelta(`Selected: ${r.answers.goal}`, 'm_ask');
          },
        };
        registry.register(stateAgent);
        registry.register(hitlAgent);
        registry.register(askAgent);

        const app = createApp({
          db,
          authConfig: makeAuthConfig(),
          googleVerifier: makeFakeVerifier(),
          agent: {
            enabled: true,
            registry,
            repository: repo,
            checkpointer: createMemoryCheckpointer(),
            maxConcurrentRuns: 4,
            maxUserConcurrentRuns: 2,
          },
        });

        const user1 = await signIn(app, 'u-h-1', 'uh1@example.com');
        const user2 = await signIn(app, 'u-h-2', 'uh2@example.com');

        // ── #12: State delta patching + retryable flush + durable finalization
        const tState = await request(app)
          .post('/api/v1/agent/threads')
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ agentId: 'state-test', state: { counter: 0 } });
        const tStateId = tState.body.data._id as string;

        const [rA, rB] = await Promise.all([
          request(app)
            .post(`/api/v1/agent/threads/${tStateId}/runs`)
            .set('Authorization', `Bearer ${user1.accessToken}`)
            .send({ message: 'go', clientRequestId: 'claim-1' }),
          request(app)
            .post(`/api/v1/agent/threads/${tStateId}/runs`)
            .set('Authorization', `Bearer ${user1.accessToken}`)
            .send({ message: 'go', clientRequestId: 'claim-2' }),
        ]);
        const statuses = [rA.status, rB.status].sort();
        expect(statuses).toEqual([202, 409]);
        const stateRunId = (rA.status === 202 ? rA : rB).body.data.runId as string;

        await app.agentRuntime.runner.waitForRun(stateRunId);
        expect(failedOnce).toBe(true);

        const hydratedState = await request(app)
          .get(`/api/v1/agent/threads/${tStateId}`)
          .set('Authorization', `Bearer ${user1.accessToken}`);
        expect(hydratedState.body.data.thread.state.counter).toBe(42);
        expect(hydratedState.body.data.thread.stateVersion).toBeGreaterThanOrEqual(1);
        expect(hydratedState.body.data.messages[1].text).toBe('Patched!');

        // Simulate TTL expiry by deleting seq 1 and verifying replay.gap event
        const firstIdx = repo.events.findIndex((e) => e.runId === stateRunId && e.seq === 1);
        if (firstIdx >= 0) repo.events.splice(firstIdx, 1);
        const gapRes = await request(app)
          .get(`/api/v1/agent/runs/${stateRunId}/stream?afterSeq=0`)
          .set('Authorization', `Bearer ${user1.accessToken}`);
        const gapFrames = parseSseFrames(gapRes.text);
        expect(
          gapFrames.some((f) => f.data.type === 'CUSTOM' && f.data.name === 'replay.gap'),
        ).toBe(true);

        // ── #13: Durable HITL Approval pause → hydrate → auth → idempotent resume
        const tHitl = await request(app)
          .post('/api/v1/agent/threads')
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ agentId: 'hitl-test' });
        const tHitlId = tHitl.body.data._id as string;
        const rHitlStart = await request(app)
          .post(`/api/v1/agent/threads/${tHitlId}/runs`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ message: 'delete my progress' });
        const hitlRunId = rHitlStart.body.data.runId as string;
        await app.agentRuntime.runner.waitForRun(hitlRunId);

        const hitlHydrate = await request(app)
          .get(`/api/v1/agent/threads/${tHitlId}`)
          .set('Authorization', `Bearer ${user1.accessToken}`);
        expect(hitlHydrate.body.data.pendingApprovals).toHaveLength(1);
        const approval = hitlHydrate.body.data.pendingApprovals[0];
        expect(approval.argsPreview.apiKey).toBe('[REDACTED]');
        expect(repo.runs.get(hitlRunId)?.status).toBe('waiting_for_approval');

        // Unauthorized user cannot approve
        const crossApprove = await request(app)
          .post(`/api/v1/agent/approvals/${approval._id}/decision`)
          .set('Authorization', `Bearer ${user2.accessToken}`)
          .send({ type: 'approve' });
        expect(crossApprove.status).toBe(404);

        // Disallowed decision rejected
        const badDecision = await request(app)
          .post(`/api/v1/agent/approvals/${approval._id}/decision`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ type: 'edit', editedArgs: {} });
        expect(badDecision.status).toBe(400);

        // Approve resumes run
        const approveRes = await request(app)
          .post(`/api/v1/agent/approvals/${approval._id}/decision`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ type: 'approve', idempotencyKey: 'apr-key-1' });
        expect(approveRes.status).toBe(202);
        await app.agentRuntime.runner.waitForRun(hitlRunId);
        expect(repo.runs.get(hitlRunId)?.status).toBe('completed');

        // Duplicate idempotencyKey returns 200 duplicate: true
        const dupApprove = await request(app)
          .post(`/api/v1/agent/approvals/${approval._id}/decision`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ type: 'approve', idempotencyKey: 'apr-key-1' });
        expect(dupApprove.status).toBe(200);
        expect(dupApprove.body.data.duplicate).toBe(true);

        // ── #14: Durable Ask User Question pause → validate → answer → resume
        const tAsk = await request(app)
          .post('/api/v1/agent/threads')
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ agentId: 'ask-test' });
        const tAskId = tAsk.body.data._id as string;
        const rAskStart = await request(app)
          .post(`/api/v1/agent/threads/${tAskId}/runs`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ message: 'help me study' });
        const askRunId = rAskStart.body.data.runId as string;
        await app.agentRuntime.runner.waitForRun(askRunId);

        const askHydrate = await request(app)
          .get(`/api/v1/agent/threads/${tAskId}`)
          .set('Authorization', `Bearer ${user1.accessToken}`);
        expect(askHydrate.body.data.pendingInteractions).toHaveLength(1);
        const interaction = askHydrate.body.data.pendingInteractions[0];
        expect(repo.runs.get(askRunId)?.status).toBe('waiting_for_input');

        // Rejects invalid option
        const badAnswer = await request(app)
          .post(`/api/v1/agent/interactions/${interaction._id}/answer`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ answers: { goal: 'invalid_option' } });
        expect(badAnswer.status).toBe(400);

        // Cross-user rejected
        const crossAnswer = await request(app)
          .post(`/api/v1/agent/interactions/${interaction._id}/answer`)
          .set('Authorization', `Bearer ${user2.accessToken}`)
          .send({ answers: { goal: 'depth' } });
        expect(crossAnswer.status).toBe(404);

        // Valid answer resumes run
        const okAnswer = await request(app)
          .post(`/api/v1/agent/interactions/${interaction._id}/answer`)
          .set('Authorization', `Bearer ${user1.accessToken}`)
          .send({ answers: { goal: 'depth' }, idempotencyKey: 'ans-key-1' });
        expect(okAnswer.status).toBe(202);
        await app.agentRuntime.runner.waitForRun(askRunId);
        expect(repo.runs.get(askRunId)?.status).toBe('completed');

        const afterAsk = await request(app)
          .get(`/api/v1/agent/threads/${tAskId}`)
          .set('Authorization', `Bearer ${user1.accessToken}`);
        expect(afterAsk.body.data.messages.some((m: { text: string }) => m.text === 'Selected: depth')).toBe(true);
      } finally {
        await pg.close();
      }
    },
  );

  it('normalizes and caches thread title hashes with TTL', async () => {
    const h1 = computeTitleCacheHash('general-chat', 'gpt-5.4-nano', '  Hello   GATE  World! ');
    const h2 = computeTitleCacheHash('general-chat', 'gpt-5.4-nano', 'hello gate world!');
    const h3 = computeTitleCacheHash('general-chat', 'other-model', 'hello gate world!');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);

    const repo = new InMemoryAgentRepository();
    await repo.setCachedTitle(h1, 'GATE Study Greeting', 60_000);
    expect(await repo.getCachedTitle(h1)).toBe('GATE Study Greeting');

    await repo.setCachedTitle(h3, 'Expired Title', -1);
    expect(await repo.getCachedTitle(h3)).toBeNull();
  });

  it('validates rich ask_user_question input types (date, date_range, time, slider, rating, textarea)', () => {
    const parsed = askUserQuestionInputSchema.parse({
      title: 'Study plan setup',
      questions: [
        {
          id: 'exam_date',
          question: 'Target exam date?',
          type: 'date',
          validation: { minDate: '2026-01-01', maxDate: '2028-12-31' },
        },
        {
          id: 'sprint',
          question: 'Revision window?',
          type: 'date_range',
          validation: { minDate: '2026-01-01' },
        },
        {
          id: 'daily_hrs',
          question: 'Daily hours?',
          type: 'slider',
          defaultValue: 4,
          validation: { min: 1, max: 12, step: 0.5, unit: 'hrs' },
        },
        {
          id: 'confidence',
          question: 'Current confidence?',
          type: 'rating',
          validation: { maxStars: 5 },
        },
      ],
    });

    expect(
      validateInteractionAnswers(parsed.questions, {
        exam_date: '2027-02-07',
        sprint: { start: '2027-01-01', end: '2027-01-31' },
        daily_hrs: 5.5,
        confidence: 4,
      }),
    ).toEqual({
      exam_date: '2027-02-07',
      sprint: { start: '2027-01-01', end: '2027-01-31' },
      daily_hrs: 5.5,
      confidence: 4,
    });

    expect(() =>
      validateInteractionAnswers(parsed.questions, {
        exam_date: '2025-01-01',
        sprint: { start: '2027-01-01', end: '2027-01-31' },
        daily_hrs: 5,
        confidence: 3,
      }),
    ).toThrow(/minimum date/);

    expect(() =>
      validateInteractionAnswers(
        [{ id: 't', question: 'Time?', type: 'time', required: true, allowCustomAnswer: false }],
        { t: '25:99' },
      ),
    ).toThrow(/HH:mm/);

    expect(() =>
      validateInteractionAnswers(
        [
          {
            id: 'notes',
            question: 'Goals?',
            type: 'textarea',
            required: true,
            allowCustomAnswer: false,
            validation: { minLength: 5 },
          },
        ],
        { notes: 'hi' },
      ),
    ).toThrow(/too short/);

    expect(() =>
      askUserQuestionInputSchema.parse({
        questions: [{ id: 's', question: 'Pick?', type: 'slider' }],
      }),
    ).toThrow();
  });
});
