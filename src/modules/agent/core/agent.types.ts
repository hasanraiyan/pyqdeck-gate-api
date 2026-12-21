import type { z } from 'zod';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { InterruptOnConfig } from 'langchain';
import type { SubAgent } from 'deepagents';

/** RFC 6902 JSON Patch operation used with AG-UI STATE_DELTA events. */
export interface JsonPatchOp {
  op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
  path: string;
  value?: unknown;
  from?: string;
}

/** Generic UI block envelope emitted by domain tools via AG-UI TOOL_CALL_RESULT. */
export interface UiBlockEnvelope {
  blockId: string;
  type: string;
  data: Record<string, unknown>;
}

/** Token and turn usage recorded asynchronously after/during runs. */
export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** Runtime context passed to domain plugins when executing a single run. */
export interface AgentRuntimeContext {
  userId: string;
  deviceSessionId: string;
  threadId: string;
  runId: string;
  agentId: string;
  mode: string;
  state: Record<string, unknown>;
  signal: AbortSignal;
  emitUiBlock: (block: UiBlockEnvelope) => Promise<void>;
  emitStateDelta: (patch: JsonPatchOp[]) => Promise<void>;
  emitStepStatus: (agent: string, label: string) => Promise<void>;
}

/**
 * Domain plugin contract. Future agents (e.g. GATE in Phase 2) implement this
 * interface and register with `AgentRegistry` without editing `core/`.
 */
export interface AgentDefinition {
  id: string;
  name: string;
  description?: string;
  allowedModes: string[];
  defaultMode: string;
  provider?: 'openai' | 'google_genai' | 'anthropic';
  model?: string;
  maxSteps?: number;
  /** Opt-in built-in `write_todos` planning middleware (`todoListMiddleware`). Defaults to `false`. */
  enableTodos?: boolean;
  /** Opt-in durable `ask_user_question` tool (Issue #14). Defaults to `false`. */
  enableAskUserQuestion?: boolean;
  /** Opt-in native Deep Agents HITL approval policy per tool (Issue #13). */
  interruptOn?: Record<string, boolean | InterruptOnConfig>;
  /** Optional long-term memory file paths under `/memories/` (e.g. `['/memories/AGENTS.md']`). */
  memoryPaths?: string[];
  /** Optional procedural skill paths (read-only/on-demand in Deep Agents). */
  skillsPaths?: string[];
  systemPrompt: (ctx: AgentRuntimeContext) => string;
  buildTools: (ctx: AgentRuntimeContext) => StructuredToolInterface[];
  buildSubagents?: (ctx: AgentRuntimeContext) => SubAgent[];
  stateSchema?: z.ZodType;
  uiBlockSchemas?: Record<string, z.ZodType>;
  /**
   * Optional custom executor hook (used in tests or non-LLM plugins).
   * When omitted, `agent.factory.ts` runs `createDeepAgent`.
   */
  runCustom?: (
    input: { message: string; ctx: AgentRuntimeContext; resume?: unknown },
    callbacks: {
      onTextDelta: (delta: string, messageId: string) => Promise<void>;
      onStepStart: (stepName: string) => Promise<void>;
      onStepFinish: (stepName: string) => Promise<void>;
      onToolStart: (toolCallId: string, toolName: string, args: string) => Promise<void>;
      onToolEnd: (toolCallId: string) => Promise<void>;
      onToolResult: (toolCallId: string, messageId: string, content: string) => Promise<void>;
      onUsage: (usage: Partial<AgentUsage>) => void;
    },
  ) => Promise<{
    interrupts?: Array<{
      id: string;
      kind: 'approval' | 'ask_user_question';
      payload: Record<string, unknown>;
    }>;
  } | void>;
}

/** Standard AG-UI event envelope stored with monotonic `seq` per run. */
export interface StoredAgUiEvent {
  runId: string;
  threadId: string;
  seq: number;
  event: Record<string, unknown>;
  createdAt: Date;
}

export type RunStatus =
  | 'running'
  | 'waiting_for_approval'
  | 'waiting_for_input'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Explicit run lifecycle state-machine transitions (Issues #12, #13, #14). */
export const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  running: ['waiting_for_approval', 'waiting_for_input', 'completed', 'failed', 'cancelled'],
  waiting_for_approval: ['running', 'failed', 'cancelled'],
  waiting_for_input: ['running', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export interface ChatThreadRecord {
  _id: string;
  userId: string;
  agentId: string;
  title: string;
  mode: string;
  state: Record<string, unknown>;
  /** Monotonic version incremented whenever canonical `state` is persisted (Issue #12). */
  stateVersion?: number;
  activeRunId: string | null;
  lastSeq: number;
  pinned: boolean;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface ChatRunRecord {
  _id: string;
  threadId: string;
  userId: string;
  deviceSessionId: string;
  agentId: string;
  mode: string;
  clientRequestId: string | null;
  traceId: string | null;
  status: RunStatus;
  lastSeq: number;
  usage: AgentUsage;
  error: { code: string; message: string } | null;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface ChatAttachment {
  type: 'image';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  dataBase64: string;
  name?: string;
}

export interface ChatMessageRecord {
  _id: string;
  threadId: string;
  runId: string | null;
  role: 'user' | 'assistant';
  text: string;
  attachments?: ChatAttachment[];
  uiBlocks: UiBlockEnvelope[];
  status: 'completed' | 'cancelled' | 'failed';
  createdAt: Date;
}

export interface ChatUsageDayRecord {
  userId: string;
  day: string; // YYYY-MM-DD (UTC)
  turns: number;
  inputTokens: number;
  outputTokens: number;
  updatedAt: Date;
}

// ── Issue #13: Durable Human-in-the-Loop Approvals ───────────────────────────

export type ApprovalDecisionType = 'approve' | 'edit' | 'reject' | 'respond';
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'edited'
  | 'rejected'
  | 'responded'
  | 'expired'
  | 'cancelled';

export interface ApprovalDecisionPayload {
  type: ApprovalDecisionType;
  editedArgs?: Record<string, unknown>;
  message?: string;
}

export interface AgentApprovalRecord {
  _id: string;
  runId: string;
  threadId: string;
  userId: string;
  agentId: string;
  interruptId: string;
  toolName: string;
  description: string;
  /** Redacted, client-safe preview of the tool arguments (no secrets). */
  argsPreview: Record<string, unknown>;
  allowedDecisions: ApprovalDecisionType[];
  status: ApprovalStatus;
  decision: ApprovalDecisionPayload | null;
  decisionBy: string | null;
  decisionIdempotencyKey: string | null;
  expiresAt: Date;
  createdAt: Date;
  resolvedAt: Date | null;
}

// ── Issue #14: Durable Ask User Question Interactions ────────────────────────

export type InteractionQuestionType =
  | 'single_select'
  | 'multi_select'
  | 'text'
  | 'textarea'
  | 'number'
  | 'slider'
  | 'rating'
  | 'date'
  | 'date_range'
  | 'time'
  | 'boolean';

export interface InteractionQuestionOption {
  label: string;
  description?: string;
  value?: string;
}

export interface InteractionQuestionSpec {
  id: string;
  question: string;
  description?: string;
  type: InteractionQuestionType;
  options?: InteractionQuestionOption[];
  required: boolean;
  allowCustomAnswer: boolean;
  placeholder?: string;
  defaultValue?: unknown;
  validation?: {
    minLength?: number;
    maxLength?: number;
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    minDate?: string;
    maxDate?: string;
    maxStars?: number;
  };
}

export type InteractionStatus = 'pending' | 'answered' | 'expired' | 'cancelled';

export interface AgentInteractionRecord {
  _id: string;
  runId: string;
  threadId: string;
  userId: string;
  agentId: string;
  interruptId: string;
  title?: string;
  context?: string;
  questions: InteractionQuestionSpec[];
  status: InteractionStatus;
  answers: Record<string, unknown> | null;
  answerIdempotencyKey: string | null;
  expiresAt: Date;
  createdAt: Date;
  answeredAt: Date | null;
}

/**
 * Non-blocking usage/quota hook interface. Credits/limits policy is intentionally
 * deferred; the default implementation records usage async and allows all runs.
 */
export interface UsageMeter {
  canStartRun(userId: string): Promise<{ allowed: boolean; reason?: string }>;
  recordTurnAsync(userId: string): void;
  recordUsageAsync(userId: string, usage: AgentUsage): void;
  flush(): Promise<void>;
}

/**
 * Pub/sub abstraction for live run events. In-memory EventEmitter for single
 * instance; swappable to MongoDB Change Streams or Redis for multi-instance.
 */
export interface RunEventBus {
  publish(runId: string, event: StoredAgUiEvent): void;
  subscribe(runId: string, handler: (event: StoredAgUiEvent) => void): () => void;
}
