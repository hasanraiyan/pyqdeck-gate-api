import { EventType, type BaseEvent } from '@ag-ui/core';
import { EventEncoder } from '@ag-ui/encoder';
import type { StoredAgUiEvent } from '@/modules/agent/core/agent.types';

const encoder = new EventEncoder();

/** Common optional base properties shared by AG-UI 1.0 events. */
export interface AgUiEventExtras {
  metadata?: Record<string, unknown>;
  rawEvent?: unknown;
  subagentRunId?: string;
}

function base(extras?: AgUiEventExtras): Record<string, unknown> {
  return {
    timestamp: Date.now(),
    ...(extras?.metadata ? { metadata: extras.metadata } : {}),
    ...(extras?.rawEvent !== undefined ? { rawEvent: extras.rawEvent } : {}),
    ...(extras?.subagentRunId ? { subagentRunId: extras.subagentRunId } : {}),
  };
}

/** Encodes a stored AG-UI event as an SSE frame prefixed with monotonic `id: <seq>`. */
export function encodeAgUiSseFrame(stored: StoredAgUiEvent): string {
  const payload = stored.event as unknown as BaseEvent;
  const encoded = encoder.encodeSSE(payload);
  return `id: ${stored.seq}\n${encoded}`;
}

/**
 * Full AG-UI 1.0 event builders (excluding deprecated `THINKING_*` events).
 * See https://docs.ag-ui.com/concepts/events
 */
export const agUiEvents = {
  // ── Lifecycle Events ────────────────────────────────────────────────────────
  runStarted(
    threadId: string,
    runId: string,
    opts?: {
      parentRunId?: string;
      input?: Record<string, unknown>;
    } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.RUN_STARTED,
      threadId,
      runId,
      ...(opts?.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(opts?.input ? { input: opts.input } : {}),
      ...base(opts),
    };
  },

  runFinished(
    threadId: string,
    runId: string,
    opts?: {
      result?: Record<string, unknown>;
      outcome?:
        | { type: 'success' }
        | { type: 'interrupt'; interrupts: unknown[] };
    } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.RUN_FINISHED,
      threadId,
      runId,
      ...(opts?.result ? { result: opts.result } : {}),
      ...(opts?.outcome ? { outcome: opts.outcome } : {}),
      ...base(opts),
    };
  },

  runError(
    message: string,
    code?: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.RUN_ERROR,
      message,
      ...(code ? { code } : {}),
      ...base(extras),
    };
  },

  stepStarted(stepName: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.STEP_STARTED,
      stepName,
      ...base(extras),
    };
  },

  stepFinished(stepName: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.STEP_FINISHED,
      stepName,
      ...base(extras),
    };
  },

  // ── Text Message Events ─────────────────────────────────────────────────────
  textStart(
    messageId: string,
    role: 'developer' | 'system' | 'assistant' | 'user' | 'tool' = 'assistant',
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TEXT_MESSAGE_START,
      messageId,
      role,
      ...base(extras),
    };
  },

  textContent(
    messageId: string,
    delta: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta,
      ...base(extras),
    };
  },

  textEnd(messageId: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.TEXT_MESSAGE_END,
      messageId,
      ...base(extras),
    };
  },

  textChunk(
    opts: { messageId?: string; role?: 'developer' | 'system' | 'assistant' | 'user'; delta?: string } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TEXT_MESSAGE_CHUNK,
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
      ...(opts.role ? { role: opts.role } : {}),
      ...(opts.delta !== undefined ? { delta: opts.delta } : {}),
      ...base(opts),
    };
  },

  // ── Tool Call Events ────────────────────────────────────────────────────────
  toolCallStart(
    toolCallId: string,
    toolCallName: string,
    opts?: { parentMessageId?: string } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName,
      ...(opts?.parentMessageId ? { parentMessageId: opts.parentMessageId } : {}),
      ...base(opts),
    };
  },

  toolCallArgs(
    toolCallId: string,
    delta: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId,
      delta,
      ...base(extras),
    };
  },

  toolCallEnd(toolCallId: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.TOOL_CALL_END,
      toolCallId,
      ...base(extras),
    };
  },

  toolCallResult(
    messageId: string,
    toolCallId: string,
    content: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TOOL_CALL_RESULT,
      messageId,
      toolCallId,
      content,
      role: 'tool',
      ...base(extras),
    };
  },

  toolCallChunk(
    opts: {
      toolCallId?: string;
      toolCallName?: string;
      parentMessageId?: string;
      delta?: string;
    } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.TOOL_CALL_CHUNK,
      ...(opts.toolCallId ? { toolCallId: opts.toolCallId } : {}),
      ...(opts.toolCallName ? { toolCallName: opts.toolCallName } : {}),
      ...(opts.parentMessageId ? { parentMessageId: opts.parentMessageId } : {}),
      ...(opts.delta !== undefined ? { delta: opts.delta } : {}),
      ...base(opts),
    };
  },

  // ── State Management Events ─────────────────────────────────────────────────
  stateSnapshot(
    snapshot: Record<string, unknown>,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.STATE_SNAPSHOT,
      snapshot,
      ...base(extras),
    };
  },

  stateDelta(delta: unknown[], extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.STATE_DELTA,
      delta,
      ...base(extras),
    };
  },

  messagesSnapshot(
    messages: unknown[],
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.MESSAGES_SNAPSHOT,
      messages,
      ...base(extras),
    };
  },

  // ── Activity Events ─────────────────────────────────────────────────────────
  activitySnapshot(
    messageId: string,
    activityType: string,
    content: Record<string, unknown>,
    opts?: { replace?: boolean } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId,
      activityType,
      content,
      ...(opts?.replace !== undefined ? { replace: opts.replace } : {}),
      ...base(opts),
    };
  },

  activityDelta(
    messageId: string,
    activityType: string,
    patch: unknown[],
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.ACTIVITY_DELTA,
      messageId,
      activityType,
      patch,
      ...base(extras),
    };
  },

  // ── Reasoning Events (replaces deprecated THINKING_*) ───────────────────────
  reasoningStart(messageId: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.REASONING_START,
      messageId,
      ...base(extras),
    };
  },

  reasoningMessageStart(
    messageId: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.REASONING_MESSAGE_START,
      messageId,
      role: 'reasoning',
      ...base(extras),
    };
  },

  reasoningMessageContent(
    messageId: string,
    delta: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.REASONING_MESSAGE_CONTENT,
      messageId,
      delta,
      ...base(extras),
    };
  },

  reasoningMessageEnd(
    messageId: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.REASONING_MESSAGE_END,
      messageId,
      ...base(extras),
    };
  },

  reasoningMessageChunk(
    messageId: string,
    delta: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.REASONING_MESSAGE_CHUNK,
      messageId,
      delta,
      ...base(extras),
    };
  },

  reasoningEnd(messageId: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.REASONING_END,
      messageId,
      ...base(extras),
    };
  },

  reasoningEncryptedValue(
    subtype: 'message' | 'tool-call',
    entityId: string,
    encryptedValue: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.REASONING_ENCRYPTED_VALUE,
      subtype,
      entityId,
      encryptedValue,
      ...base(extras),
    };
  },

  // ── Subagent Events ─────────────────────────────────────────────────────────
  subagentStarted(
    subagentRunId: string,
    name: string,
    opts?: {
      description?: string;
      parentSubagentRunId?: string;
      parentToolCallId?: string;
      parentMessageId?: string;
    } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.SUBAGENT_STARTED,
      subagentRunId,
      name,
      ...(opts?.description ? { description: opts.description } : {}),
      ...(opts?.parentSubagentRunId ? { parentSubagentRunId: opts.parentSubagentRunId } : {}),
      ...(opts?.parentToolCallId ? { parentToolCallId: opts.parentToolCallId } : {}),
      ...(opts?.parentMessageId ? { parentMessageId: opts.parentMessageId } : {}),
      ...base(opts),
    };
  },

  subagentFinished(
    subagentRunId: string,
    opts?: {
      result?: Record<string, unknown>;
      outcome?:
        | { type: 'success' }
        | { type: 'suspended'; interruptIds?: string[] };
    } & AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.SUBAGENT_FINISHED,
      subagentRunId,
      ...(opts?.result ? { result: opts.result } : {}),
      ...(opts?.outcome ? { outcome: opts.outcome } : {}),
      ...base(opts),
    };
  },

  subagentError(
    subagentRunId: string,
    message: string,
    code?: string,
    extras?: AgUiEventExtras,
  ): Record<string, unknown> {
    return {
      type: EventType.SUBAGENT_ERROR,
      subagentRunId,
      message,
      ...(code ? { code } : {}),
      ...base(extras),
    };
  },

  // ── Special Events ──────────────────────────────────────────────────────────
  raw(event: unknown, source?: string, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.RAW,
      event,
      ...(source ? { source } : {}),
      ...base(extras),
    };
  },

  custom(name: string, value: unknown, extras?: AgUiEventExtras): Record<string, unknown> {
    return {
      type: EventType.CUSTOM,
      name,
      value,
      ...base(extras),
    };
  },
};

export function isTerminalAgUiEvent(event: Record<string, unknown>): boolean {
  return event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR;
}
