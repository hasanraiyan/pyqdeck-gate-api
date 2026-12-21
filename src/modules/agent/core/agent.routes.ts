import express, { Router } from 'express';
import { AppError } from '@/common/errors/app-error';
import { ok } from '@/common/http/respond';
import { limiter } from '@/common/middlewares/rate-limit';
import { validate } from '@/common/middlewares/validate';
import { env } from '@/config/env';
import type { Db } from '@/db/db';
import { getPrincipal, requireAuth } from '@/modules/auth/auth.middleware';
import type { AuthService } from '@/modules/auth/auth.service';
import {
  agUiEvents,
  encodeAgUiSseFrame,
  isTerminalAgUiEvent,
} from '@/modules/agent/core/agent.agui';
import {
  interactionIdParam,
  submitInteractionAnswerBody,
} from '@/modules/agent/core/agent.ask-user';
import {
  approvalDecisionBody,
  approvalIdParam,
} from '@/modules/agent/core/agent.hitl';
import {
  createThreadBody,
  listThreadsQuery,
  runIdParam,
  startRunBody,
  streamRunQuery,
  threadIdParam,
  transcribeQuery,
  updateThreadBody,
} from '@/modules/agent/core/agent.schema';
import type { AgentService } from '@/modules/agent/core/agent.service';
import { defaultTranscribe, type TranscribeFn } from '@/modules/agent/core/agent.stt';
import type {
  ChatAttachment,
  RunEventBus,
  StoredAgUiEvent,
} from '@/modules/agent/core/agent.types';

const SSE_PING_MS = 15_000;

export interface AgentRouterOptions {
  enabled?: boolean;
  isDbReady: () => boolean;
  service: AgentService;
  bus: RunEventBus;
  rateLimitMax?: number;
  transcribe?: TranscribeFn;
}

function parseAfterSeq(headerValue: unknown, queryValue?: number): number {
  if (typeof queryValue === 'number' && Number.isFinite(queryValue) && queryValue >= 0) {
    return queryValue;
  }
  if (typeof headerValue === 'string') {
    const parsed = Number.parseInt(headerValue.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

export function createAgentRouter(
  db: Db,
  getAuth: () => AuthService | null,
  options: AgentRouterOptions,
): Router {
  const router = Router();
  const authMiddleware = requireAuth(getAuth, db);
  const agentLimiter = limiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: options.rateLimitMax ?? env.AGENT_RATE_LIMIT_MAX,
  });

  // Strict auth-only access on every /agent route
  router.use('/agent', authMiddleware, agentLimiter, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const requireEnabled = () => {
    const enabled = options.enabled ?? env.AGENT_ENABLED;
    if (!enabled) {
      throw new AppError(503, 'Agent server is disabled', 'AGENT_DISABLED');
    }
    if (!options.isDbReady()) {
      throw new AppError(503, 'Agent storage is not configured', 'AGENT_DB_NOT_CONFIGURED');
    }
  };

  router.get('/agent/status', (_req, res) => {
    const enabled = options.enabled ?? env.AGENT_ENABLED;
    return ok(res, {
      enabled,
      dbReady: options.isDbReady(),
      agents: options.service.listAgents(),
    });
  });

  // Configurable backend Speech-to-Text (raw audio bytes; no multer dependency needed)
  router.post(
    '/agent/transcribe',
    express.raw({
      type: ['audio/*', 'application/octet-stream'],
      limit: env.AGENT_STT_MAX_BYTES,
    }),
    validate({ query: transcribeQuery }),
    async (req, res) => {
      const enabled = options.enabled ?? env.AGENT_ENABLED;
      if (!enabled) {
        throw new AppError(503, 'Agent server is disabled', 'AGENT_DISABLED');
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw AppError.badRequest('Audio body is required');
      }
      const query = res.locals.validated.query as { language?: string; prompt?: string };
      const transcribe = options.transcribe ?? defaultTranscribe;
      const result = await transcribe({
        audio: req.body,
        mimeType: req.headers['content-type'] ?? 'audio/webm',
        language: query.language,
        prompt: query.prompt,
      });
      return ok(res, result);
    },
  );

  router.post(
    '/agent/threads',
    validate({ body: createThreadBody }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const body = res.locals.validated.body as {
        agentId: string;
        title?: string;
        mode?: string;
        state?: Record<string, unknown>;
      };
      const thread = await options.service.createThread(principal.user.id, body);
      return res.status(201).json({ data: thread });
    },
  );

  router.get(
    '/agent/threads',
    validate({ query: listThreadsQuery }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const query = res.locals.validated.query as {
        agentId?: string;
        page: number;
        limit: number;
      };
      const { items, total } = await options.service.listThreads(principal.user.id, query);
      return res.json({
        data: items,
        meta: {
          page: query.page,
          limit: query.limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / query.limit)),
        },
      });
    },
  );

  router.get(
    '/agent/threads/:threadId',
    validate({ params: threadIdParam }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { threadId } = res.locals.validated.params as { threadId: string };
      const hydrated = await options.service.getThreadHydrated(threadId, principal.user.id);
      return ok(res, hydrated);
    },
  );

  router.patch(
    '/agent/threads/:threadId',
    validate({ params: threadIdParam, body: updateThreadBody }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { threadId } = res.locals.validated.params as { threadId: string };
      const body = res.locals.validated.body as {
        title?: string;
        pinned?: boolean;
        mode?: string;
        state?: Record<string, unknown>;
      };
      const updated = await options.service.updateThread(threadId, principal.user.id, body);
      return ok(res, updated);
    },
  );

  router.delete(
    '/agent/threads/:threadId',
    validate({ params: threadIdParam }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { threadId } = res.locals.validated.params as { threadId: string };
      await options.service.deleteThread(threadId, principal.user.id);
      return res.status(204).end();
    },
  );

  router.post(
    '/agent/threads/:threadId/runs',
    express.json({ limit: '12mb' }),
    validate({ params: threadIdParam, body: startRunBody }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { threadId } = res.locals.validated.params as { threadId: string };
      const body = res.locals.validated.body as {
        message: string;
        mode?: string;
        state?: Record<string, unknown>;
        clientRequestId?: string;
        attachments?: ChatAttachment[];
      };
      const { run, existing } = await options.service.startRun(
        threadId,
        principal.user.id,
        principal.session.id,
        body,
      );
      return res.status(existing ? 200 : 202).json({
        data: {
          runId: run._id,
          threadId: run.threadId,
          status: run.status,
          lastSeq: run.lastSeq,
          traceId: run.traceId,
          streamUrl: `/api/v1/agent/runs/${run._id}/stream`,
          existing,
        },
      });
    },
  );

  router.get(
    '/agent/runs/:runId',
    validate({ params: runIdParam }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { runId } = res.locals.validated.params as { runId: string };
      const run = await options.service.getRun(runId, principal.user.id);
      return ok(res, run);
    },
  );

  router.post(
    '/agent/runs/:runId/cancel',
    validate({ params: runIdParam }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { runId } = res.locals.validated.params as { runId: string };
      const run = await options.service.cancelRun(runId, principal.user.id);
      return res.status(202).json({
        data: {
          runId: run._id,
          status: run.status,
          cancelRequested: true,
        },
      });
    },
  );

  // Issue #13: Authorized, atomic, idempotent Human-in-the-Loop approval decision
  router.post(
    '/agent/approvals/:approvalId/decision',
    validate({ params: approvalIdParam, body: approvalDecisionBody }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { approvalId } = res.locals.validated.params as { approvalId: string };
      const body = res.locals.validated.body as {
        type: 'approve' | 'edit' | 'reject' | 'respond';
        editedArgs?: Record<string, unknown>;
        message?: string;
        idempotencyKey?: string;
      };
      const result = await options.service.decideApproval(approvalId, principal.user.id, body);
      return res.status(result.duplicate ? 200 : 202).json({
        data: {
          approval: result.approval,
          runId: result.run?._id ?? result.approval.runId,
          status: result.run?.status ?? null,
          duplicate: result.duplicate,
        },
      });
    },
  );

  // Issue #14: Authorized, validated, atomic, idempotent Ask User Question answer
  router.post(
    '/agent/interactions/:interactionId/answer',
    validate({ params: interactionIdParam, body: submitInteractionAnswerBody }),
    async (_req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { interactionId } = res.locals.validated.params as { interactionId: string };
      const body = res.locals.validated.body as {
        answers: Record<string, unknown>;
        idempotencyKey?: string;
      };
      const result = await options.service.answerInteraction(
        interactionId,
        principal.user.id,
        body,
      );
      return res.status(result.duplicate ? 200 : 202).json({
        data: {
          interaction: result.interaction,
          runId: result.run?._id ?? result.interaction.runId,
          status: result.run?.status ?? null,
          duplicate: result.duplicate,
        },
      });
    },
  );

  /**
   * Gapless, rejoinable AG-UI SSE endpoint.
   *
   * Flow:
   * 1. Subscribe to live `RunEventBus` FIRST (buffer live events).
   * 2. Query stored events where `seq > afterSeq`.
   * 3. Flush stored events in order, tracking `lastSentSeq`.
   * 4. Flush buffered live events where `seq > lastSentSeq`, then stream live.
   * 5. Close cleanly on terminal AG-UI event (`RUN_FINISHED` / `RUN_ERROR`).
   */
  router.get(
    '/agent/runs/:runId/stream',
    validate({ params: runIdParam, query: streamRunQuery }),
    async (req, res) => {
      requireEnabled();
      const principal = getPrincipal(res);
      const { runId } = res.locals.validated.params as { runId: string };
      const query = res.locals.validated.query as { afterSeq?: number };
      const afterSeq = parseAfterSeq(req.headers['last-event-id'], query.afterSeq);

      const run = await options.service.getRun(runId, principal.user.id);

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      let closed = false;
      let replaying = true;
      let lastSentSeq = afterSeq;
      const buffered: StoredAgUiEvent[] = [];

      const pingTimer = setInterval(() => {
        if (!closed) res.write(': ping\n\n');
      }, SSE_PING_MS);
      pingTimer.unref();

      let unsubscribe = () => {};
      const closeStream = () => {
        if (closed) return;
        closed = true;
        clearInterval(pingTimer);
        unsubscribe();
        res.end();
      };

      const sendEvent = (ev: StoredAgUiEvent) => {
        if (closed || ev.seq <= lastSentSeq) return;
        lastSentSeq = ev.seq;
        res.write(encodeAgUiSseFrame(ev));
        if (isTerminalAgUiEvent(ev.event)) {
          closeStream();
        }
      };

      unsubscribe = options.bus.subscribe(runId, (ev) => {
        if (closed) return;
        if (replaying) {
          buffered.push(ev);
        } else {
          sendEvent(ev);
        }
      });

      req.on('close', closeStream);
      res.on('close', closeStream);
      res.on('finish', closeStream);

      // Issue #12: Detect TTL expiry / replay gaps so clients know to re-hydrate snapshot.
      const bounds = await options.service.getEventBounds(runId);
      if (
        bounds.earliestSeq !== null &&
        ((afterSeq > 0 && bounds.earliestSeq > afterSeq + 1) ||
          (afterSeq === 0 && bounds.earliestSeq > 1))
      ) {
        res.write(
          encodeAgUiSseFrame({
            runId,
            threadId: run.threadId,
            seq: afterSeq,
            event: agUiEvents.custom('replay.gap', {
              requestedAfterSeq: afterSeq,
              earliestAvailableSeq: bounds.earliestSeq,
              latestSeq: bounds.latestSeq,
              replayComplete: false,
            }),
            createdAt: new Date(),
          }),
        );
      }

      const missed = await options.service.listEventsAfter(runId, afterSeq);
      for (const ev of missed) {
        sendEvent(ev);
        if (closed) return;
      }

      replaying = false;
      buffered.sort((a, b) => a.seq - b.seq);
      for (const ev of buffered) {
        sendEvent(ev);
        if (closed) return;
      }

      // If run already finished before we attached and no terminal event remained, close cleanly.
      const latest = run.status === 'running' ? await options.service.getRun(runId, principal.user.id) : run;
      if (latest.status !== 'running') {
        closeStream();
      }
    },
  );

  return router;
}
