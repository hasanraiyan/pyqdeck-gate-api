import crypto from 'node:crypto';
import { Command, type BaseCheckpointSaver, type BaseStore } from '@langchain/langgraph';
import { AppError } from '@/common/errors/app-error';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { agUiEvents, isTerminalAgUiEvent } from '@/modules/agent/core/agent.agui';
import { buildDeepAgentForRun, resolveChatModel } from '@/modules/agent/core/agent.factory';
import { buildNativeHitlResumePayload, redactArgsPreview } from '@/modules/agent/core/agent.hitl';
import { applyJsonPatch } from '@/modules/agent/core/agent.patch';
import type { AgentRegistry } from '@/modules/agent/core/agent.registry';
import type { AgentRepository } from '@/modules/agent/core/agent.repository';
import {
  finishAgentSpanError,
  finishAgentSpanOk,
  getSpanTraceId,
  shouldTraceContent,
  startAgentSpan,
} from '@/modules/agent/core/agent.telemetry';
import type {
  AgentApprovalRecord,
  AgentDefinition,
  AgentInteractionRecord,
  AgentRuntimeContext,
  AgentUsage,
  ApprovalDecisionPayload,
  ApprovalDecisionType,
  ChatAttachment,
  ChatRunRecord,
  ChatThreadRecord,
  InteractionQuestionSpec,
  JsonPatchOp,
  RunEventBus,
  RunStatus,
  StoredAgUiEvent,
  UiBlockEnvelope,
  UsageMeter,
} from '@/modules/agent/core/agent.types';

const FLUSH_INTERVAL_MS = 150;
const FLUSH_RETRY_DELAYS_MS = [50, 150, 300] as const;
const DEFAULT_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const TITLE_CACHE_MAX = 500;
const TITLE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function computeTitleCacheHash(agentId: string, model: string, message: string): string {
  const normalized = message.slice(0, 600).toLowerCase().replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha256').update(`${agentId}|${model}|${normalized}`).digest('hex');
}
const CRITICAL_EVENT_TYPES = new Set([
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT',
  'STATE_DELTA',
  'CUSTOM',
]);

interface ActiveRunHandle {
  runId: string;
  threadId: string;
  userId: string;
  abortController: AbortController;
  cancelRequested: boolean;
  seq: number;
  done: Promise<void>;
}

interface PendingInterruptDescriptor {
  id: string;
  kind: 'approval' | 'ask_user_question';
  payload: Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeInterruptItem(item: unknown): PendingInterruptDescriptor | null {
  if (!item || typeof item !== 'object') return null;
  const obj = item as { id?: unknown; value?: unknown };
  const id = typeof obj.id === 'string' && obj.id.length > 0 ? obj.id : `int_${crypto.randomUUID()}`;
  const payload =
    obj.value && typeof obj.value === 'object' && !Array.isArray(obj.value)
      ? (obj.value as Record<string, unknown>)
      : {};
  const kind: 'approval' | 'ask_user_question' =
    payload.kind === 'ask_user_question' ? 'ask_user_question' : 'approval';
  return { id, kind, payload };
}

function extractLangGraphInterrupts(value: unknown): PendingInterruptDescriptor[] {
  if (!value || typeof value !== 'object') return [];
  const rawList = (value as { __interrupt__?: unknown }).__interrupt__;
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out: PendingInterruptDescriptor[] = [];
  for (const item of rawList) {
    const normalized = normalizeInterruptItem(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Official LangGraph JS fallback: reads pending interrupts directly from
 * `graph.getState({ configurable: { thread_id } }).tasks[].interrupts`,
 * since `streamEvents` v2 does not always emit `__interrupt__` in `on_chain_end`.
 */
function extractInterruptsFromState(snapshot: unknown): PendingInterruptDescriptor[] {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const tasks = (snapshot as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return [];
  const out: PendingInterruptDescriptor[] = [];
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const interrupts = (task as { interrupts?: unknown }).interrupts;
    if (!Array.isArray(interrupts)) continue;
    for (const item of interrupts) {
      const normalized = normalizeInterruptItem(item);
      if (normalized) out.push(normalized);
    }
  }
  return out;
}

/**
 * Detached Run Manager (hardened for Issues #12, #13, #14).
 *
 * - Runs execute independently of any HTTP response socket.
 * - `emitStateDelta` applies validated RFC 6902 JSON Patch ops to canonical `state`.
 * - Event persistence retries failed batches with bounded backoff (no silent drops).
 * - Atomic thread claiming prevents concurrent runs on the same thread.
 * - Durable-first finalization persists messages/run/thread state BEFORE emitting `RUN_FINISHED`.
 * - Supports native LangGraph/Deep Agents durable pause/resume for HITL approvals (#13)
 *   and structured Ask User Question interactions (#14).
 */
export class AgentRunner {
  private readonly activeRuns = new Map<string, ActiveRunHandle>();
  private readonly activeByThread = new Map<string, string>();
  private readonly titleCacheL1 = new Map<string, { title: string; expiresAt: number }>();

  constructor(
    private readonly registry: AgentRegistry,
    private readonly getRepo: () => Promise<AgentRepository>,
    private readonly getCheckpointer: () => Promise<BaseCheckpointSaver>,
    private readonly bus: RunEventBus,
    private readonly usageMeter: UsageMeter,
    private readonly limits: {
      runTimeoutMs?: number;
      maxConcurrentRuns?: number;
      maxUserConcurrentRuns?: number;
    } = {},
    private readonly getStore?: () => Promise<BaseStore>,
  ) {}

  private get runTimeoutMs() {
    return this.limits.runTimeoutMs ?? env.AGENT_RUN_TIMEOUT_MS;
  }
  private get maxConcurrentRuns() {
    return this.limits.maxConcurrentRuns ?? env.AGENT_MAX_CONCURRENT_RUNS;
  }
  private get maxUserConcurrentRuns() {
    return this.limits.maxUserConcurrentRuns ?? env.AGENT_MAX_USER_CONCURRENT_RUNS;
  }

  countActiveForUser(userId: string): number {
    let count = 0;
    for (const h of this.activeRuns.values()) {
      if (h.userId === userId) count++;
    }
    return count;
  }

  async recoverStaleRuns(): Promise<number> {
    const repo = await this.getRepo();
    const cutoff = new Date(Date.now() - this.runTimeoutMs);
    const recovered = await repo.recoverStaleRuns(cutoff);
    if (recovered > 0) {
      logger.warn({ recovered }, 'Recovered stale running agent runs on boot');
    }
    return recovered;
  }

  async startRun(params: {
    thread: ChatThreadRecord;
    userId: string;
    deviceSessionId: string;
    message: string;
    mode: string;
    state: Record<string, unknown>;
    clientRequestId?: string;
    attachments?: ChatAttachment[];
  }): Promise<{ run: ChatRunRecord; existing: boolean }> {
    const repo = await this.getRepo();
    const agent = this.registry.get(params.thread.agentId);

    if (!agent.allowedModes.includes(params.mode)) {
      throw AppError.badRequest(
        `Mode '${params.mode}' is not allowed for agent '${agent.id}'`,
      );
    }

    // Idempotency: return existing run for duplicate clientRequestId.
    if (params.clientRequestId) {
      const existing = await repo.findRunByClientRequestId(
        params.thread._id,
        params.clientRequestId,
      );
      if (existing) {
        return { run: existing, existing: true };
      }
    }

    if (this.countActiveForUser(params.userId) >= this.maxUserConcurrentRuns) {
      throw new AppError(429, 'Too many active runs for this user', 'USER_CONCURRENCY_LIMIT');
    }
    if (this.activeRuns.size >= this.maxConcurrentRuns) {
      throw new AppError(503, 'Agent server is at capacity, try again shortly', 'AGENT_BUSY');
    }

    // Non-blocking quota/usage hook check.
    const quota = await this.usageMeter.canStartRun(params.userId);
    if (!quota.allowed) {
      throw new AppError(429, quota.reason ?? 'Usage limit reached', 'USAGE_LIMIT_EXCEEDED');
    }

    const runId = `run_${crypto.randomUUID()}`;
    // Atomic claim prevents race conditions across concurrent requests / workers (Issue #12).
    const claimed = await repo.claimThreadRun(
      params.thread._id,
      params.userId,
      runId,
      params.state,
    );
    if (!claimed || this.activeByThread.has(params.thread._id)) {
      throw new AppError(409, 'A run is already active in this thread', 'RUN_ALREADY_ACTIVE');
    }

    const now = new Date();
    const span = startAgentSpan('agent.run', {
      'session.id': params.thread._id,
      'run.id': runId,
      'agent.id': agent.id,
      'agent.mode': params.mode,
      'auth.session_id': params.deviceSessionId,
      'enduser.id': params.userId,
      ...(shouldTraceContent() ? { 'gen_ai.prompt': params.message } : {}),
    });

    const run: ChatRunRecord = {
      _id: runId,
      threadId: params.thread._id,
      userId: params.userId,
      deviceSessionId: params.deviceSessionId,
      agentId: agent.id,
      mode: params.mode,
      clientRequestId: params.clientRequestId ?? null,
      traceId: getSpanTraceId(span),
      status: 'running',
      lastSeq: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      error: null,
      startedAt: now,
      finishedAt: null,
    };

    try {
      await repo.createRun(run);
      await repo.insertMessage({
        _id: `msg_${crypto.randomUUID()}`,
        threadId: params.thread._id,
        runId,
        role: 'user',
        text: params.message,
        ...(params.attachments && params.attachments.length > 0
          ? { attachments: params.attachments }
          : {}),
        uiBlocks: [],
        status: 'completed',
        createdAt: now,
      });
    } catch (err) {
      await repo.setThreadActiveRun(params.thread._id, null).catch(() => undefined);
      finishAgentSpanError(span, err);
      throw err;
    }

    this.usageMeter.recordTurnAsync(params.userId);

    const abortController = new AbortController();
    const handle: ActiveRunHandle = {
      runId,
      threadId: params.thread._id,
      userId: params.userId,
      abortController,
      cancelRequested: false,
      seq: 0,
      done: Promise.resolve(),
    };

    this.activeRuns.set(runId, handle);
    this.activeByThread.set(params.thread._id, runId);

    handle.done = this.executeRun(
      handle,
      agent,
      run,
      params.message,
      params.state,
      repo,
      span,
      params.attachments,
      params.thread.lastSeq === 0 ? params.thread.title : null,
      undefined,
    );
    return { run, existing: false };
  }

  /** Resumes a paused run after an authorized HITL approval decision (Issue #13). */
  async resumeFromApproval(
    approval: AgentApprovalRecord,
    decision: ApprovalDecisionPayload,
  ): Promise<ChatRunRecord> {
    const repo = await this.getRepo();
    const run = await repo.getRun(approval.runId, approval.userId);
    if (!run) throw AppError.notFound('Run not found');
    const thread = await repo.getThread(approval.threadId, approval.userId);
    if (!thread) throw AppError.notFound('Thread not found');
    const agent = this.registry.get(run.agentId);

    const resumePayload = buildNativeHitlResumePayload(decision, approval.toolName);
    await repo.setRunStatus(run._id, 'running', run.lastSeq);
    const updatedRun: ChatRunRecord = { ...run, status: 'running' };

    const abortController = new AbortController();
    const handle: ActiveRunHandle = {
      runId: run._id,
      threadId: thread._id,
      userId: approval.userId,
      abortController,
      cancelRequested: false,
      seq: run.lastSeq,
      done: Promise.resolve(),
    };
    const span = startAgentSpan('agent.run.resume_approval', {
      'session.id': thread._id,
      'run.id': run._id,
      'approval.id': approval._id,
      'approval.decision': decision.type,
    });

    this.activeRuns.set(run._id, handle);
    this.activeByThread.set(thread._id, run._id);

    handle.done = this.executeRun(
      handle,
      agent,
      updatedRun,
      '',
      thread.state,
      repo,
      span,
      undefined,
      null,
      resumePayload,
    );
    return updatedRun;
  }

  /** Resumes a paused run after validated Ask User Question answers (Issue #14). */
  async resumeFromInteraction(
    interaction: AgentInteractionRecord,
    answers: Record<string, unknown>,
  ): Promise<ChatRunRecord> {
    const repo = await this.getRepo();
    const run = await repo.getRun(interaction.runId, interaction.userId);
    if (!run) throw AppError.notFound('Run not found');
    const thread = await repo.getThread(interaction.threadId, interaction.userId);
    if (!thread) throw AppError.notFound('Thread not found');
    const agent = this.registry.get(run.agentId);

    const resumePayload = { answers };
    await repo.setRunStatus(run._id, 'running', run.lastSeq);
    const updatedRun: ChatRunRecord = { ...run, status: 'running' };

    const abortController = new AbortController();
    const handle: ActiveRunHandle = {
      runId: run._id,
      threadId: thread._id,
      userId: interaction.userId,
      abortController,
      cancelRequested: false,
      seq: run.lastSeq,
      done: Promise.resolve(),
    };
    const span = startAgentSpan('agent.run.resume_interaction', {
      'session.id': thread._id,
      'run.id': run._id,
      'interaction.id': interaction._id,
    });

    this.activeRuns.set(run._id, handle);
    this.activeByThread.set(thread._id, run._id);

    handle.done = this.executeRun(
      handle,
      agent,
      updatedRun,
      '',
      thread.state,
      repo,
      span,
      undefined,
      null,
      resumePayload,
    );
    return updatedRun;
  }

  /** Idempotent cancel: aborts active LLM/tool/subagent stream or closes paused run cleanly. */
  async cancelRun(runId: string, userId: string): Promise<ChatRunRecord> {
    const repo = await this.getRepo();
    const run = await repo.getRun(runId, userId);
    if (!run) {
      throw AppError.notFound('Run not found');
    }
    const handle = this.activeRuns.get(runId);
    if (handle) {
      handle.cancelRequested = true;
      handle.abortController.abort(new Error('CANCELLED_BY_USER'));
      return run;
    }
    // If paused waiting for approval or user input, close cleanly immediately.
    if (run.status === 'waiting_for_approval' || run.status === 'waiting_for_input') {
      await Promise.all([
        repo.cancelPendingApprovalsForRun(runId),
        repo.cancelPendingInteractionsForRun(runId),
      ]);
      const finishedAt = new Date();
      await repo.finishRun(runId, {
        status: 'cancelled',
        lastSeq: run.lastSeq,
        usage: run.usage,
        error: null,
        finishedAt,
      });
      await repo.setThreadActiveRun(run.threadId, null, run.lastSeq);
      return { ...run, status: 'cancelled', finishedAt };
    }
    return run;
  }

  async cancelThreadRun(threadId: string, userId: string): Promise<void> {
    const runId = this.activeByThread.get(threadId);
    if (runId) {
      await this.cancelRun(runId, userId).catch(() => undefined);
    }
  }

  async waitForRun(runId: string): Promise<void> {
    const handle = this.activeRuns.get(runId);
    if (handle) await handle.done;
  }

  async shutdownAll(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const handle of this.activeRuns.values()) {
      handle.cancelRequested = true;
      handle.abortController.abort(new Error('SERVER_SHUTDOWN'));
      pending.push(handle.done);
    }
    await Promise.allSettled(pending);
  }

  private async executeRun(
    handle: ActiveRunHandle,
    agent: AgentDefinition,
    run: ChatRunRecord,
    message: string,
    initialState: Record<string, unknown>,
    repo: AgentRepository,
    span: ReturnType<typeof startAgentSpan>,
    attachments?: ChatAttachment[],
    autoTitleOriginal: string | null = null,
    resumePayload?: unknown,
  ): Promise<void> {
    const { runId, threadId, userId } = handle;
    let state: Record<string, unknown> = structuredClone(initialState);
    const uiBlocks: UiBlockEnvelope[] = [];
    const usage: AgentUsage = { ...run.usage };
    const assistantMsgId = `msg_${crypto.randomUUID()}`;
    let assistantText = '';
    let textMessageOpen = false;
    let pendingInterrupts: PendingInterruptDescriptor[] = [];

    // Retryable micro-batch persistence queue (Issue #12: never silently drop failed batches).
    let eventQueue: StoredAgUiEvent[] = [];
    let flushing: Promise<void> = Promise.resolve();
    const flushEvents = async (): Promise<void> => {
      if (eventQueue.length === 0) return;
      const batch = eventQueue;
      eventQueue = [];
      const flushSpan = startAgentSpan('agent.persist.flush', {
        'run.id': runId,
        'batch.size': batch.length,
      });
      let lastErr: unknown;
      for (let attempt = 0; attempt <= FLUSH_RETRY_DELAYS_MS.length; attempt++) {
        try {
          await repo.appendEvents(batch);
          const last = batch[batch.length - 1];
          if (last) await repo.updateRunProgress(runId, last.seq);
          finishAgentSpanOk(flushSpan);
          return;
        } catch (err) {
          lastErr = err;
          const delay = FLUSH_RETRY_DELAYS_MS[attempt];
          if (delay !== undefined) {
            await sleep(delay);
          }
        }
      }
      // Put failed batch back at front so it is never silently discarded.
      eventQueue = [...batch, ...eventQueue];
      logger.error({ err: lastErr, runId, batchSize: batch.length }, 'Failed to persist agent run events after retries');
      finishAgentSpanError(flushSpan, lastErr);
    };
    const scheduleFlush = () => {
      flushing = flushing.then(() => flushEvents());
    };
    const flushTimer = setInterval(scheduleFlush, FLUSH_INTERVAL_MS);
    flushTimer.unref();

    const emit = async (event: Record<string, unknown>): Promise<void> => {
      const seq = ++handle.seq;
      const stored: StoredAgUiEvent = {
        runId,
        threadId,
        seq,
        event,
        createdAt: new Date(),
      };
      this.bus.publish(runId, stored);
      eventQueue.push(stored);
      const eventType = typeof event.type === 'string' ? event.type : '';
      if (CRITICAL_EVENT_TYPES.has(eventType) || isTerminalAgUiEvent(event)) {
        scheduleFlush();
        await flushing;
      }
    };

    const timeoutTimer = setTimeout(() => {
      handle.abortController.abort(new Error('RUN_TIMEOUT'));
    }, this.runTimeoutMs);
    timeoutTimer.unref();

    const ctx: AgentRuntimeContext = {
      userId,
      deviceSessionId: run.deviceSessionId,
      threadId,
      runId,
      agentId: agent.id,
      mode: run.mode,
      state,
      signal: handle.abortController.signal,
      emitUiBlock: async (block: UiBlockEnvelope) => {
        const schema = agent.uiBlockSchemas?.[block.type];
        const validatedData = schema
          ? (schema.parse(block.data) as Record<string, unknown>)
          : block.data;
        const normalized: UiBlockEnvelope = {
          blockId: block.blockId,
          type: block.type,
          data: validatedData,
        };
        uiBlocks.push(normalized);
        const toolCallId = `ui_${block.blockId}`;
        await emit(
          agUiEvents.toolCallResult(`tmsg_${block.blockId}`, toolCallId, JSON.stringify(normalized)),
        );
      },
      // Issue #12 fix: apply validated JSON Patch to canonical `state` BEFORE emitting!
      emitStateDelta: async (patch: JsonPatchOp[]) => {
        state = applyJsonPatch(state, patch);
        ctx.state = state;
        await emit(agUiEvents.stateDelta(patch));
      },
      emitStepStatus: async (stepAgent: string, label: string) => {
        await emit(agUiEvents.stepStarted(stepAgent, { metadata: { label } }));
      },
    };

    const ensureTextOpen = async (msgId = assistantMsgId) => {
      if (!textMessageOpen) {
        textMessageOpen = true;
        await emit(agUiEvents.textStart(msgId));
      }
    };

    const closeTextIfOpen = async (msgId = assistantMsgId) => {
      if (textMessageOpen) {
        textMessageOpen = false;
        await emit(agUiEvents.textEnd(msgId));
      }
    };

    let finalStatus: Exclude<RunStatus, 'running'> = 'completed';
    let finalError: { code: string; message: string } | null = null;
    let runActive = true;

    // Fire-and-forget parallel thread title generation (0ms added to agent answer time).
    if (autoTitleOriginal !== null && !agent.runCustom && env.AGENT_API_KEY) {
      void this.generateThreadTitleSafe({
        agent,
        repo,
        threadId,
        userId,
        originalTitle: autoTitleOriginal,
        message,
        emitIfActive: async (event) => {
          if (runActive && !handle.abortController.signal.aborted) {
            await emit(event);
          }
        },
      });
    }

    try {
      await emit(
        agUiEvents.runStarted(threadId, runId, {
          ...(run.traceId ? { metadata: { traceId: run.traceId } } : {}),
        }),
      );

      if (agent.runCustom) {
        const result = await agent.runCustom(
          { message, ctx, resume: resumePayload },
          {
            onTextDelta: async (delta, msgId) => {
              if (handle.abortController.signal.aborted) return;
              await ensureTextOpen(msgId || assistantMsgId);
              assistantText += delta;
              await emit(agUiEvents.textContent(msgId || assistantMsgId, delta));
            },
            onStepStart: async (stepName) => {
              await emit(agUiEvents.stepStarted(stepName));
            },
            onStepFinish: async (stepName) => {
              await emit(agUiEvents.stepFinished(stepName));
            },
            onToolStart: async (toolCallId, toolName, args) => {
              await emit(agUiEvents.toolCallStart(toolCallId, toolName));
              if (args) await emit(agUiEvents.toolCallArgs(toolCallId, args));
            },
            onToolEnd: async (toolCallId) => {
              await emit(agUiEvents.toolCallEnd(toolCallId));
            },
            onToolResult: async (toolCallId, msgId, content) => {
              await emit(agUiEvents.toolCallResult(msgId, toolCallId, content));
            },
            onUsage: (partial) => {
              if (partial.inputTokens) usage.inputTokens += partial.inputTokens;
              if (partial.outputTokens) usage.outputTokens += partial.outputTokens;
              usage.totalTokens = usage.inputTokens + usage.outputTokens;
            },
          },
        );
        if (result?.interrupts && result.interrupts.length > 0) {
          pendingInterrupts = result.interrupts;
        }
      } else {
        const [checkpointer, store] = await Promise.all([
          this.getCheckpointer(),
          this.getStore ? this.getStore() : Promise.resolve(undefined),
        ]);
        const graph = buildDeepAgentForRun(agent, ctx, checkpointer, store);
        const userContent =
          attachments && attachments.length > 0
            ? [
                { type: 'text' as const, text: message },
                ...attachments.map((a) => ({
                  type: 'image_url' as const,
                  image_url: { url: `data:${a.mimeType};base64,${a.dataBase64}` },
                })),
              ]
            : message;
        const graphInput =
          resumePayload !== undefined
            ? new Command({ resume: resumePayload })
            : { messages: [{ role: 'user', content: userContent }] };

        const eventStream = graph.streamEvents(graphInput, {
          version: 'v2',
          configurable: { thread_id: threadId },
          signal: handle.abortController.signal,
          ...(agent.maxSteps ? { recursionLimit: agent.maxSteps } : {}),
        });

        for await (const ev of eventStream) {
          if (handle.abortController.signal.aborted) break;
          if (ev.event === 'on_chat_model_stream') {
            const chunk = ev.data?.chunk as { content?: unknown } | undefined;
            const text =
              typeof chunk?.content === 'string'
                ? chunk.content
                : Array.isArray(chunk?.content)
                  ? chunk.content
                      .map((part) =>
                        typeof part === 'string'
                          ? part
                          : part && typeof part === 'object' && 'text' in part
                            ? String((part as { text: unknown }).text ?? '')
                            : '',
                      )
                      .join('')
                  : '';
            if (text) {
              await ensureTextOpen(assistantMsgId);
              assistantText += text;
              await emit(agUiEvents.textContent(assistantMsgId, text));
            }
          } else if (ev.event === 'on_tool_start') {
            await emit(agUiEvents.toolCallStart(ev.run_id, ev.name));
            if (ev.data?.input !== undefined) {
              await emit(agUiEvents.toolCallArgs(ev.run_id, JSON.stringify(ev.data.input)));
            }
            if (ev.name === 'write_todos' && ev.data?.input && typeof ev.data.input === 'object') {
              const todos = (ev.data.input as { todos?: unknown }).todos;
              if (Array.isArray(todos)) {
                state = applyJsonPatch(state, [
                  { op: 'add', path: '/planTodos', value: todos },
                ]);
                ctx.state = state;
                await emit(agUiEvents.activitySnapshot(`plan_${runId}`, 'PLAN', { todos }));
              }
            }
          } else if (ev.event === 'on_tool_end') {
            await emit(agUiEvents.toolCallEnd(ev.run_id));
          } else if (ev.event === 'on_chain_end') {
            const found = extractLangGraphInterrupts(ev.data?.output);
            if (found.length > 0) {
              pendingInterrupts = found;
            }
          } else if (ev.event === 'on_chat_model_end') {
            const out = ev.data?.output as
              | { usage_metadata?: { input_tokens?: number; output_tokens?: number } }
              | undefined;
            if (out?.usage_metadata) {
              usage.inputTokens += out.usage_metadata.input_tokens ?? 0;
              usage.outputTokens += out.usage_metadata.output_tokens ?? 0;
              usage.totalTokens = usage.inputTokens + usage.outputTokens;
            }
          }
        }

        // Reliable interrupt detection from persisted checkpoint state (works for both #13 & #14).
        if (!handle.abortController.signal.aborted && pendingInterrupts.length === 0) {
          const snapshot = await graph.getState({ configurable: { thread_id: threadId } });
          const fromState = extractInterruptsFromState(snapshot);
          if (fromState.length > 0) {
            pendingInterrupts = fromState;
          }
        }
      }

      if (handle.abortController.signal.aborted) {
        const reason = handle.abortController.signal.reason;
        const reasonMsg = reason instanceof Error ? reason.message : String(reason);
        if (handle.cancelRequested || reasonMsg === 'CANCELLED_BY_USER') {
          finalStatus = 'cancelled';
        } else if (reasonMsg === 'RUN_TIMEOUT') {
          finalStatus = 'failed';
          finalError = { code: 'RUN_TIMEOUT', message: 'Run timed out' };
        } else {
          finalStatus = 'cancelled';
          finalError = { code: reasonMsg || 'ABORTED', message: 'Run stopped' };
        }
      } else if (pendingInterrupts.length > 0) {
        finalStatus = pendingInterrupts.some((i) => i.kind === 'approval')
          ? 'waiting_for_approval'
          : 'waiting_for_input';
      }
    } catch (err) {
      if (handle.abortController.signal.aborted && handle.cancelRequested) {
        finalStatus = 'cancelled';
      } else {
        finalStatus = 'failed';
        finalError = {
          code: 'AGENT_RUN_ERROR',
          message: err instanceof Error ? err.message : 'Agent run failed',
        };
        logger.error({ err, runId, threadId, agentId: agent.id }, 'Agent run failed');
      }
    } finally {
      runActive = false;
      clearTimeout(timeoutTimer);
      clearInterval(flushTimer);

      try {
        await closeTextIfOpen(assistantMsgId);

        // 1) Persist any pending HITL approvals (#13) or Ask User Questions (#14) BEFORE notifying clients!
        const persistedInterrupts: Array<Record<string, unknown>> = [];
        if (finalStatus === 'waiting_for_approval' || finalStatus === 'waiting_for_input') {
          const expiresAt = new Date(Date.now() + DEFAULT_PENDING_TTL_MS);
          for (const intr of pendingInterrupts) {
            if (intr.kind === 'approval') {
              const toolName =
                typeof intr.payload.toolName === 'string'
                  ? intr.payload.toolName
                  : 'protected_tool';
              const description =
                typeof intr.payload.description === 'string'
                  ? intr.payload.description
                  : `Approval required for tool '${toolName}'`;
              const allowedRaw = intr.payload.allowedDecisions;
              const allowedDecisions: ApprovalDecisionType[] = Array.isArray(allowedRaw)
                ? (allowedRaw.filter((d) =>
                    d === 'approve' || d === 'edit' || d === 'reject' || d === 'respond',
                  ) as ApprovalDecisionType[])
                : ['approve', 'edit', 'reject'];
              const record: AgentApprovalRecord = {
                _id: `apr_${crypto.randomUUID()}`,
                runId,
                threadId,
                userId,
                agentId: agent.id,
                interruptId: intr.id,
                toolName,
                description,
                argsPreview: redactArgsPreview(intr.payload.args),
                allowedDecisions,
                status: 'pending',
                decision: null,
                decisionBy: null,
                decisionIdempotencyKey: null,
                expiresAt,
                createdAt: new Date(),
                resolvedAt: null,
              };
              await repo.createApproval(record);
              persistedInterrupts.push({
                id: record._id,
                interruptId: record.interruptId,
                kind: 'approval',
                toolName: record.toolName,
                description: record.description,
                argsPreview: record.argsPreview,
                allowedDecisions: record.allowedDecisions,
                expiresAt: record.expiresAt.toISOString(),
              });
              await emit(
                agUiEvents.custom('approval.required', persistedInterrupts[persistedInterrupts.length - 1]),
              );
            } else {
              const questions = Array.isArray(intr.payload.questions)
                ? (intr.payload.questions as InteractionQuestionSpec[])
                : [];
              const record: AgentInteractionRecord = {
                _id: `intq_${crypto.randomUUID()}`,
                runId,
                threadId,
                userId,
                agentId: agent.id,
                interruptId: intr.id,
                ...(typeof intr.payload.title === 'string' ? { title: intr.payload.title } : {}),
                ...(typeof intr.payload.context === 'string' ? { context: intr.payload.context } : {}),
                questions,
                status: 'pending',
                answers: null,
                answerIdempotencyKey: null,
                expiresAt,
                createdAt: new Date(),
                answeredAt: null,
              };
              await repo.createInteraction(record);
              persistedInterrupts.push({
                id: record._id,
                interruptId: record.interruptId,
                kind: 'ask_user_question',
                title: record.title,
                context: record.context,
                questions: record.questions,
                expiresAt: record.expiresAt.toISOString(),
              });
              await emit(
                agUiEvents.custom('interaction.required', persistedInterrupts[persistedInterrupts.length - 1]),
              );
            }
          }
        }

        // 2) DURABLE-FIRST FINALIZATION ORDER (Issue #12):
        //    Persist message, run status, and thread state BEFORE emitting terminal AG-UI event!
        const isPaused =
          finalStatus === 'waiting_for_approval' || finalStatus === 'waiting_for_input';

        if (assistantText.length > 0 || uiBlocks.length > 0) {
          const msgStatus: 'completed' | 'cancelled' | 'failed' =
            finalStatus === 'failed'
              ? 'failed'
              : finalStatus === 'cancelled'
                ? 'cancelled'
                : 'completed';
          await repo.insertMessage({
            _id: assistantMsgId,
            threadId,
            runId,
            role: 'assistant',
            text: assistantText,
            uiBlocks,
            status: msgStatus,
            createdAt: new Date(),
          });
        }

        const nextSeqEstimate = handle.seq + 1;
        if (isPaused) {
          await repo.setRunStatus(runId, finalStatus, nextSeqEstimate);
          await repo.setThreadActiveRun(threadId, runId, nextSeqEstimate, state);
        } else {
          await repo.finishRun(runId, {
            status: finalStatus,
            lastSeq: nextSeqEstimate,
            usage,
            error: finalError,
            finishedAt: new Date(),
          });
          await repo.setThreadActiveRun(threadId, null, nextSeqEstimate, state);
        }

        // 3) Now emit the terminal AG-UI event so clients observing it are guaranteed durability!
        if (finalStatus === 'failed' && finalError) {
          await emit(agUiEvents.runError(finalError.message, finalError.code));
        } else if (isPaused) {
          await emit(
            agUiEvents.runFinished(threadId, runId, {
              result: { outcome: finalStatus, usage },
              outcome: { type: 'interrupt', interrupts: persistedInterrupts },
              metadata: {
                usage,
                outcome: finalStatus,
                ...(run.traceId ? { traceId: run.traceId } : {}),
              },
            }),
          );
        } else {
          await emit(
            agUiEvents.runFinished(threadId, runId, {
              result: { outcome: finalStatus, usage },
              outcome: { type: 'success' },
              metadata: {
                usage,
                outcome: finalStatus,
                ...(run.traceId ? { traceId: run.traceId } : {}),
              },
            }),
          );
        }

        scheduleFlush();
        await flushing;
        this.usageMeter.recordUsageAsync(userId, usage);
      } catch (cleanupErr) {
        logger.error({ err: cleanupErr, runId }, 'Failed to finalize agent run');
      } finally {
        this.activeRuns.delete(runId);
        if (this.activeByThread.get(threadId) === runId) {
          this.activeByThread.delete(threadId);
        }
        if (finalStatus === 'failed' && finalError) {
          finishAgentSpanError(span, new Error(finalError.message), {
            'agent.outcome': finalStatus,
            'gen_ai.usage.input_tokens': usage.inputTokens,
            'gen_ai.usage.output_tokens': usage.outputTokens,
          });
        } else {
          finishAgentSpanOk(span, {
            'agent.outcome': finalStatus,
            'gen_ai.usage.input_tokens': usage.inputTokens,
            'gen_ai.usage.output_tokens': usage.outputTokens,
          });
        }
      }
    }
  }

  /**
   * Generates a concise 3–5 word thread title in parallel without affecting
   * the main agent run. Uses a SHA-256 normalized cache (L1 memory + L2 MongoDB)
   * so repeated prompts skip the LLM call. Any failure is logged and ignored.
   */
  private async generateThreadTitleSafe(params: {
    agent: AgentDefinition;
    repo: AgentRepository;
    threadId: string;
    userId: string;
    originalTitle: string;
    message: string;
    emitIfActive: (event: Record<string, unknown>) => Promise<void>;
  }): Promise<void> {
    try {
      const resolvedModelName = env.AGENT_TITLE_MODEL || params.agent.model || 'default';
      const cacheKey = computeTitleCacheHash(params.agent.id, resolvedModelName, params.message);

      let title: string | null = this.getTitleL1(cacheKey);
      if (!title && params.repo.getCachedTitle) {
        title = await params.repo.getCachedTitle(cacheKey);
        if (title) this.setTitleL1(cacheKey, title);
      }

      if (!title) {
        const model = resolveChatModel({
          provider: params.agent.provider,
          model: env.AGENT_TITLE_MODEL || params.agent.model,
        });
        const response = await model.invoke(
          [
            {
              role: 'system',
              content:
                'Generate a concise 3 to 5 word title summarizing the user message. Return only the plain title with no quotes, markdown, or trailing punctuation.',
            },
            { role: 'user', content: params.message.slice(0, 600) },
          ],
          { signal: AbortSignal.timeout(8_000) },
        );

        const raw =
          typeof response.content === 'string'
            ? response.content
            : Array.isArray(response.content)
              ? response.content
                  .map((part) =>
                    typeof part === 'string'
                      ? part
                      : part && typeof part === 'object' && 'text' in part
                        ? String((part as { text: unknown }).text ?? '')
                        : '',
                  )
                  .join('')
              : '';

        title = raw
          .replace(/^["'`]+|["'`]+$/g, '')
          .replace(/[.!?]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80);

        if (!title) return;

        this.setTitleL1(cacheKey, title);
        if (params.repo.setCachedTitle) {
          await params.repo.setCachedTitle(cacheKey, title, TITLE_CACHE_TTL_MS);
        }
      }

      const latest = await params.repo.getThread(params.threadId, params.userId);
      if (!latest || latest.title !== params.originalTitle) return;

      await params.repo.updateThread(params.threadId, params.userId, { title });
      await params.emitIfActive(
        agUiEvents.custom('thread.title', {
          threadId: params.threadId,
          title,
        }),
      );
    } catch (err) {
      logger.warn({ err, threadId: params.threadId }, 'Parallel thread title generation failed');
    }
  }

  private getTitleL1(key: string): string | null {
    const entry = this.titleCacheL1.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.titleCacheL1.delete(key);
      return null;
    }
    // Refresh recency for simple LRU eviction.
    this.titleCacheL1.delete(key);
    this.titleCacheL1.set(key, entry);
    return entry.title;
  }

  private setTitleL1(key: string, title: string): void {
    if (this.titleCacheL1.size >= TITLE_CACHE_MAX) {
      const oldestKey = this.titleCacheL1.keys().next().value;
      if (oldestKey) this.titleCacheL1.delete(oldestKey);
    }
    this.titleCacheL1.set(key, { title, expiresAt: Date.now() + TITLE_CACHE_TTL_MS });
  }
}
