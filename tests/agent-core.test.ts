import { generateKeyPairSync, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '@/app';
import { createMemoryCheckpointer } from '@/modules/agent/core/agent.checkpointer';
import { AgentRegistry } from '@/modules/agent/core/agent.registry';
import { InMemoryAgentRepository } from '@/modules/agent/core/agent.repository';
import type { AgentDefinition } from '@/modules/agent/core/agent.types';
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
    .send({ client: 'android', id_token: `${sub}|${nonce}|${email}`, device_label: 'Test Device' });
  return {
    accessToken: res.body.data.access_token as string,
    sessionId: res.body.data.session_id as string,
  };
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
    if (dataLine) {
      frames.push({ id, data: JSON.parse(dataLine) as Record<string, unknown> });
    }
  }
  return frames;
}

function makeEchoAgent(opts?: { delayMs?: number; chunks?: string[] }): AgentDefinition {
  return {
    id: 'test-echo',
    name: 'Test Echo Agent',
    allowedModes: ['default', 'brief'],
    defaultMode: 'default',
    systemPrompt: () => 'Echo test agent',
    buildTools: () => [],
    uiBlockSchemas: {
      demo_card: z.object({ title: z.string() }),
    },
    async runCustom({ message, ctx }, cb) {
      await cb.onStepStart('echo_worker');
      const chunks = opts?.chunks ?? ['Hello, ', message];
      for (const part of chunks) {
        if (ctx.signal.aborted) break;
        await cb.onTextDelta(part, 'msg_test');
        if (opts?.delayMs) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, opts.delayMs);
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
        }
      }
      if (!ctx.signal.aborted) {
        await ctx.emitUiBlock({
          blockId: 'blk_1',
          type: 'demo_card',
          data: { title: `Card for ${message}` },
        });
      }
      await cb.onStepFinish('echo_worker');
      cb.onUsage({ inputTokens: 12, outputTokens: 8 });
    },
  };
}

describe('Core Agent Server (Phase 1)', () => {
  it('enforces auth-only, isolation, CRUD, detached runs, replay rejoin, idempotency, cancel, usage, and boot recovery', { timeout: 60_000 }, async () => {
    const { pg, db } = await seededDb();
    try {
      const repo = new InMemoryAgentRepository();
      const registry = new AgentRegistry();
      registry.register(makeEchoAgent({ delayMs: 25, chunks: ['Part1 ', 'Part2 ', 'Part3 '] }));
      const checkpointer = createMemoryCheckpointer();

      const app = createApp({
        db,
        authConfig: makeAuthConfig(),
        googleVerifier: makeFakeVerifier(),
        agent: {
          enabled: true,
          registry,
          repository: repo,
          checkpointer,
          maxConcurrentRuns: 4,
          maxUserConcurrentRuns: 2,
          runTimeoutMs: 5_000,
        },
      });

      // 1. Strict auth-only (401 without JWT)
      const unauthStatus = await request(app).get('/api/v1/agent/status');
      expect(unauthStatus.status).toBe(401);
      const unauthCreate = await request(app)
        .post('/api/v1/agent/threads')
        .send({ agentId: 'test-echo' });
      expect(unauthCreate.status).toBe(401);

      const user1 = await signIn(app, 'user-1', 'u1@example.com');
      const user2 = await signIn(app, 'user-2', 'u2@example.com');

      // 2. Status returns registered agent
      const statusRes = await request(app)
        .get('/api/v1/agent/status')
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.enabled).toBe(true);
      expect(statusRes.body.data.dbReady).toBe(true);
      expect(statusRes.body.data.agents[0].id).toBe('test-echo');

      // 3. Thread CRUD + cross-user isolation (404)
      const createRes = await request(app)
        .post('/api/v1/agent/threads')
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ agentId: 'test-echo', title: 'My First Chat' });
      expect(createRes.status).toBe(201);
      const threadId = createRes.body.data._id as string;

      const crossRead = await request(app)
        .get(`/api/v1/agent/threads/${threadId}`)
        .set('Authorization', `Bearer ${user2.accessToken}`);
      expect(crossRead.status).toBe(404);

      const patchRes = await request(app)
        .patch(`/api/v1/agent/threads/${threadId}`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ title: 'Renamed Chat', pinned: true });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.data.title).toBe('Renamed Chat');
      expect(patchRes.body.data.pinned).toBe(true);

      // 4. Detached run + idempotency + deviceSessionId tracking
      const runStart1 = await request(app)
        .post(`/api/v1/agent/threads/${threadId}/runs`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ message: 'ping', clientRequestId: 'req-abc' });
      expect(runStart1.status).toBe(202);
      const runId1 = runStart1.body.data.runId as string;

      // Duplicate clientRequestId returns existing run (no duplicate charge/run)
      const runDup = await request(app)
        .post(`/api/v1/agent/threads/${threadId}/runs`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ message: 'ping', clientRequestId: 'req-abc' });
      expect(runDup.status).toBe(200);
      expect(runDup.body.data.runId).toBe(runId1);
      expect(runDup.body.data.existing).toBe(true);

      // 409 when sending a second active run in the same thread
      const conflictRun = await request(app)
        .post(`/api/v1/agent/threads/${threadId}/runs`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ message: 'second message', clientRequestId: 'req-xyz' });
      expect(conflictRun.status).toBe(409);

      // Device session ID is recorded on the run
      const storedRun = repo.runs.get(runId1);
      expect(storedRun?.deviceSessionId).toBe(user1.sessionId);

      // Wait for detached run to finish WITHOUT any SSE client connected!
      await app.agentRuntime.runner.waitForRun(runId1);
      const finishedRun = await request(app)
        .get(`/api/v1/agent/runs/${runId1}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(finishedRun.status).toBe(200);
      expect(finishedRun.body.data.status).toBe('completed');
      expect(finishedRun.body.data.usage.inputTokens).toBe(12);
      expect(finishedRun.body.data.usage.outputTokens).toBe(8);

      // 5. Rejoinable AG-UI SSE replay with Last-Event-ID (zero gaps / zero duplicates)
      const fullStreamRes = await request(app)
        .get(`/api/v1/agent/runs/${runId1}/stream`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(fullStreamRes.status).toBe(200);
      const allFrames = parseSseFrames(fullStreamRes.text);
      expect(allFrames.length).toBeGreaterThanOrEqual(5);
      expect(allFrames[0]?.data.type).toBe('RUN_STARTED');
      expect(allFrames[allFrames.length - 1]?.data.type).toBe('RUN_FINISHED');
      expect(allFrames.some((f) => f.data.type === 'TOOL_CALL_RESULT')).toBe(true);

      const replayRes = await request(app)
        .get(`/api/v1/agent/runs/${runId1}/stream`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .set('Last-Event-ID', '2');
      const replayedFrames = parseSseFrames(replayRes.text);
      expect(replayedFrames.every((f) => f.id > 2)).toBe(true);
      expect(replayedFrames.map((f) => f.id)).toEqual(
        allFrames.filter((f) => f.id > 2).map((f) => f.id),
      );

      // 6. Hydrated thread contains persisted user + assistant message with uiBlocks
      const hydrate = await request(app)
        .get(`/api/v1/agent/threads/${threadId}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(hydrate.status).toBe(200);
      expect(hydrate.body.data.messages).toHaveLength(2);
      expect(hydrate.body.data.messages[1].text).toBe('Part1 Part2 Part3 ');
      expect(hydrate.body.data.messages[1].uiBlocks).toHaveLength(1);
      expect(hydrate.body.data.messages[1].uiBlocks[0].type).toBe('demo_card');

      // 7. Instant stop/cancel preserves partial text & marks cancelled
      const slowThread = await request(app)
        .post('/api/v1/agent/threads')
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ agentId: 'test-echo', title: 'Cancel Test' });
      const slowThreadId = slowThread.body.data._id as string;

      const slowStart = await request(app)
        .post(`/api/v1/agent/threads/${slowThreadId}/runs`)
        .set('Authorization', `Bearer ${user1.accessToken}`)
        .send({ message: 'go slow' });
      const slowRunId = slowStart.body.data.runId as string;

      // Cancel right away
      const cancelRes = await request(app)
        .post(`/api/v1/agent/runs/${slowRunId}/cancel`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(cancelRes.status).toBe(202);
      await app.agentRuntime.runner.waitForRun(slowRunId);

      const cancelledRun = repo.runs.get(slowRunId);
      expect(cancelledRun?.status).toBe('cancelled');

      // 8. Non-blocking usage flush writes turns & tokens
      await app.agentRuntime.usageMeter.flush();
      const usageEntries = [...repo.usage.values()];
      expect(usageEntries.length).toBeGreaterThanOrEqual(1);
      expect(usageEntries[0]?.turns).toBe(2);

      // 9. Boot recovery marks stale running runs as failed (SERVER_RESTARTED)
      await repo.createRun({
        _id: 'run_stale',
        threadId,
        userId: 'stale-u',
        deviceSessionId: 'stale-s',
        agentId: 'test-echo',
        mode: 'default',
        clientRequestId: null,
        traceId: null,
        status: 'running',
        lastSeq: 1,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: null,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: null,
      });
      const recovered = await app.agentRuntime.recoverStaleRuns();
      expect(recovered).toBe(1);
      expect(repo.runs.get('run_stale')?.status).toBe('failed');
      expect(repo.runs.get('run_stale')?.error?.code).toBe('SERVER_RESTARTED');

      // 10. Soft-delete thread removes it immediately
      const delRes = await request(app)
        .delete(`/api/v1/agent/threads/${threadId}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(delRes.status).toBe(204);
      const afterDel = await request(app)
        .get(`/api/v1/agent/threads/${threadId}`)
        .set('Authorization', `Bearer ${user1.accessToken}`);
      expect(afterDel.status).toBe(404);
    } finally {
      await pg.close();
    }
  });
});
