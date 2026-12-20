import crypto from 'node:crypto';
import type { BaseCheckpointSaver, BaseStore } from '@langchain/langgraph';
import { AppError } from '@/common/errors/app-error';
import { env } from '@/config/env';
import { logger } from '@/config/logger';
import { agUiEvents, isTerminalAgUiEvent } from '@/modules/agent/core/agent.agui';
import { buildDeepAgentForRun, resolveChatModel } from '@/modules/agent/core/agent.factory';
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
  AgentDefinition,
  AgentRuntimeContext,
  AgentUsage,
  ChatAttachment,
  ChatRunRecord,
  ChatThreadRecord,
  JsonPatchOp,
  RunEventBus,
  RunStatus,
  StoredAgUiEvent,
  UiBlockEnvelope,
  UsageMeter,
} from '@/modules/agent/core/agent.types';

const FLUSH_INTERVAL_MS = 150;
const CRITICAL_EVENT_TYPES = new Set([
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT',
  'STATE_DELTA',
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

/**
 * Detached Run Manager.
 *
 * Runs execute completely independently of any HTTP response socket so
 * disconnects never abort an active run. Events are published immediately
 * to `RunEventBus` and persisted asynchronously in micro-batches (~150ms,
 * flushed immediately on critical lifecycle/UI events).
 */
export class AgentRunner {
  private readonly activeRuns = new Map<string, ActiveRunHandle>();
  private readonly activeByThread = new Map<string, string>();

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

    // Concurrency caps: 1 active run per thread, N per user, global server cap.
    if (this.activeByThread.has(params.thread._id) || params.thread.activeRunId) {
      throw new AppError(409, 'A run is already active in this thread', 'RUN_ALREADY_ACTIVE');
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

    await repo.createRun(run);
    await repo.setThreadActiveRun(params.thread._id, runId, 0, params.state);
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
    );
    return { run, existing: false };
  }

  /** Idempotent cancel: aborts active LLM/tool/subagent stream instantly. */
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
  ): Promise<void> {
    const { runId, threadId, userId } = handle;
    const state = { ...initialState };
    const uiBlocks: UiBlockEnvelope[] = [];
    const usage: AgentUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const assistantMsgId = `msg_${crypto.randomUUID()}`;
    let assistantText = '';
    let textMessageOpen = false;

    // Non-blocking micro-batch persistence queue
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
      try {
        await repo.appendEvents(batch);
        const last = batch[batch.length - 1];
        if (last) await repo.updateRunProgress(runId, last.seq);
        finishAgentSpanOk(flushSpan);
      } catch (err) {
        logger.warn({ err, runId }, 'Failed to persist agent run event batch');
        finishAgentSpanError(flushSpan, err);
      }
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
      // Publish live FIRST — zero DB latency on streaming tokens!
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
        await emit(agUiEvents.toolCallResult(`tmsg_${block.blockId}`, toolCallId, JSON.stringify(normalized)));
      },
      emitStateDelta: async (patch: JsonPatchOp[]) => {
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
        await agent.runCustom(
          { message, ctx },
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
        const eventStream = graph.streamEvents(
          { messages: [{ role: 'user', content: userContent }] },
          {
            version: 'v2',
            configurable: { thread_id: threadId },
            signal: handle.abortController.signal,
            ...(agent.maxSteps ? { recursionLimit: agent.maxSteps } : {}),
          },
        );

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
                state.planTodos = todos;
                await emit(
                  agUiEvents.activitySnapshot(`plan_${runId}`, 'PLAN', { todos }),
                );
              }
            }
          } else if (ev.event === 'on_tool_end') {
            await emit(agUiEvents.toolCallEnd(ev.run_id));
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
        if (finalStatus === 'failed' && finalError) {
          await emit(agUiEvents.runError(finalError.message, finalError.code));
        } else {
          await emit(
            agUiEvents.runFinished(threadId, runId, {
              result: {
                outcome: finalStatus,
                usage,
              },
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

        if (assistantText.length > 0 || uiBlocks.length > 0) {
          await repo.insertMessage({
            _id: assistantMsgId,
            threadId,
            runId,
            role: 'assistant',
            text: assistantText,
            uiBlocks,
            status: finalStatus,
            createdAt: new Date(),
          });
        }

        const finishedAt = new Date();
        await repo.finishRun(runId, {
          status: finalStatus,
          lastSeq: handle.seq,
          usage,
          error: finalError,
          finishedAt,
        });
        await repo.setThreadActiveRun(threadId, null, handle.seq, state);
        // Non-blocking background token recording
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
   * the main agent run. Any failure or timeout is logged and safely ignored.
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

      const title = raw
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/[.!?]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

      if (!title) return;

      // Avoid overwriting if the user manually renamed the thread in the meantime.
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
}
