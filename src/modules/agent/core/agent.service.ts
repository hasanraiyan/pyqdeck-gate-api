import crypto from 'node:crypto';
import { AppError } from '@/common/errors/app-error';
import { logger } from '@/config/logger';
import { validateInteractionAnswers } from '@/modules/agent/core/agent.ask-user';
import { statusForDecision } from '@/modules/agent/core/agent.hitl';
import type { AgentRegistry } from '@/modules/agent/core/agent.registry';
import type { AgentRepository, EventBounds } from '@/modules/agent/core/agent.repository';
import type { AgentRunner } from '@/modules/agent/core/agent.runner';
import type {
  AgentApprovalRecord,
  AgentInteractionRecord,
  ApprovalDecisionPayload,
  ChatAttachment,
  ChatMessageRecord,
  ChatRunRecord,
  ChatThreadRecord,
  StoredAgUiEvent,
} from '@/modules/agent/core/agent.types';

export class AgentService {
  constructor(
    private readonly registry: AgentRegistry,
    private readonly getRepo: () => Promise<AgentRepository>,
    private readonly runner: AgentRunner,
  ) {}

  listAgents() {
    return this.registry.list();
  }

  async createThread(
    userId: string,
    input: { agentId: string; title?: string; mode?: string; state?: Record<string, unknown> },
  ): Promise<ChatThreadRecord> {
    const agent = this.registry.get(input.agentId);
    const mode = input.mode ?? agent.defaultMode;
    if (!agent.allowedModes.includes(mode)) {
      throw AppError.badRequest(`Mode '${mode}' is not allowed for agent '${agent.id}'`);
    }
    const now = new Date();
    const thread: ChatThreadRecord = {
      _id: `thr_${crypto.randomUUID()}`,
      userId,
      agentId: agent.id,
      title: input.title ?? 'New chat',
      mode,
      state: input.state ?? {},
      stateVersion: 0,
      activeRunId: null,
      lastSeq: 0,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const repo = await this.getRepo();
    return repo.createThread(thread);
  }

  async listThreads(
    userId: string,
    opts: { agentId?: string; page: number; limit: number },
  ): Promise<{ items: ChatThreadRecord[]; total: number }> {
    const repo = await this.getRepo();
    return repo.listThreads(userId, opts);
  }

  async getThreadHydrated(
    threadId: string,
    userId: string,
  ): Promise<{
    thread: ChatThreadRecord;
    messages: ChatMessageRecord[];
    pendingApprovals: AgentApprovalRecord[];
    pendingInteractions: AgentInteractionRecord[];
    resolvedApprovals: AgentApprovalRecord[];
    resolvedInteractions: AgentInteractionRecord[];
  }> {
    const repo = await this.getRepo();
    const thread = await repo.getThread(threadId, userId);
    if (!thread) throw AppError.notFound('Thread not found');
    const [
      messages,
      pendingApprovals,
      pendingInteractions,
      resolvedApprovals,
      resolvedInteractions,
    ] = await Promise.all([
      repo.listMessages(threadId),
      repo.listPendingApprovals(threadId, userId),
      repo.listPendingInteractions(threadId, userId),
      repo.listResolvedApprovals ? repo.listResolvedApprovals(threadId, userId) : [],
      repo.listResolvedInteractions ? repo.listResolvedInteractions(threadId, userId) : [],
    ]);
    return {
      thread,
      messages,
      pendingApprovals,
      pendingInteractions,
      resolvedApprovals,
      resolvedInteractions,
    };
  }

  async updateThread(
    threadId: string,
    userId: string,
    patch: Partial<Pick<ChatThreadRecord, 'title' | 'pinned' | 'mode' | 'state'>>,
  ): Promise<ChatThreadRecord> {
    const repo = await this.getRepo();
    if (patch.mode) {
      const existing = await repo.getThread(threadId, userId);
      if (!existing) throw AppError.notFound('Thread not found');
      const agent = this.registry.get(existing.agentId);
      if (!agent.allowedModes.includes(patch.mode)) {
        throw AppError.badRequest(`Mode '${patch.mode}' is not allowed for agent '${agent.id}'`);
      }
    }
    const updated = await repo.updateThread(threadId, userId, patch);
    if (!updated) throw AppError.notFound('Thread not found');
    return updated;
  }

  /** Soft-deletes immediately and purges checkpoints/messages/events/approvals/interactions asynchronously. */
  async deleteThread(threadId: string, userId: string): Promise<void> {
    const repo = await this.getRepo();
    await this.runner.cancelThreadRun(threadId, userId);
    const deleted = await repo.softDeleteThread(threadId, userId);
    if (!deleted) throw AppError.notFound('Thread not found');
    void repo.purgeThreadData(threadId).catch((err: unknown) => {
      logger.warn({ err, threadId }, 'Async thread data purge failed');
    });
  }

  async startRun(
    threadId: string,
    userId: string,
    deviceSessionId: string,
    input: {
      message: string;
      mode?: string;
      state?: Record<string, unknown>;
      clientRequestId?: string;
      attachments?: ChatAttachment[];
    },
  ): Promise<{ run: ChatRunRecord; existing: boolean }> {
    const repo = await this.getRepo();
    const thread = await repo.getThread(threadId, userId);
    if (!thread) throw AppError.notFound('Thread not found');
    return this.runner.startRun({
      thread,
      userId,
      deviceSessionId,
      message: input.message,
      mode: input.mode ?? thread.mode,
      state: input.state ?? thread.state,
      clientRequestId: input.clientRequestId,
      attachments: input.attachments,
    });
  }

  async getRun(runId: string, userId: string): Promise<ChatRunRecord> {
    const repo = await this.getRepo();
    const run = await repo.getRun(runId, userId);
    if (!run) throw AppError.notFound('Run not found');
    return run;
  }

  async listEventsAfter(runId: string, afterSeq: number): Promise<StoredAgUiEvent[]> {
    const repo = await this.getRepo();
    return repo.listEventsAfter(runId, afterSeq);
  }

  async getEventBounds(runId: string): Promise<EventBounds> {
    const repo = await this.getRepo();
    return repo.getEventBounds(runId);
  }

  async cancelRun(runId: string, userId: string): Promise<ChatRunRecord> {
    return this.runner.cancelRun(runId, userId);
  }

  /**
   * Issue #13: Atomic, authorized, idempotent Human-in-the-Loop approval decision.
   */
  async decideApproval(
    approvalId: string,
    userId: string,
    input: ApprovalDecisionPayload & { idempotencyKey?: string },
  ): Promise<{ approval: AgentApprovalRecord; run?: ChatRunRecord; duplicate: boolean }> {
    const repo = await this.getRepo();
    const existing = await repo.getApproval(approvalId, userId);
    if (!existing) throw AppError.notFound('Approval not found');

    // Idempotent retry check
    if (
      existing.status !== 'pending' &&
      input.idempotencyKey &&
      existing.decisionIdempotencyKey === input.idempotencyKey
    ) {
      return { approval: existing, duplicate: true };
    }
    if (existing.status !== 'pending') {
      throw new AppError(409, `Approval is already '${existing.status}'`, 'APPROVAL_NOT_PENDING');
    }
    if (existing.expiresAt.getTime() < Date.now()) {
      await repo.resolveApprovalAtomic(approvalId, userId, {
        status: 'expired',
        decision: { type: 'reject', message: 'Approval expired' },
        decisionBy: userId,
        decisionIdempotencyKey: null,
        resolvedAt: new Date(),
      });
      throw new AppError(410, 'Approval request has expired', 'APPROVAL_EXPIRED');
    }
    if (!existing.allowedDecisions.includes(input.type)) {
      throw AppError.badRequest(
        `Decision '${input.type}' is not allowed for this approval`,
      );
    }

    const decision: ApprovalDecisionPayload = {
      type: input.type,
      ...(input.editedArgs !== undefined ? { editedArgs: input.editedArgs } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
    };
    const resolved = await repo.resolveApprovalAtomic(approvalId, userId, {
      status: statusForDecision(input.type),
      decision,
      decisionBy: userId,
      decisionIdempotencyKey: input.idempotencyKey ?? null,
      resolvedAt: new Date(),
    });
    if (!resolved) {
      throw new AppError(409, 'Approval was already decided', 'APPROVAL_CONFLICT');
    }

    const run = await this.runner.resumeFromApproval(resolved, decision);
    return { approval: resolved, run, duplicate: false };
  }

  /**
   * Issue #14: Atomic, authorized, validated, idempotent Ask User Question answer submission.
   * Distinct from HITL approvals — answers can never approve sensitive actions.
   */
  async answerInteraction(
    interactionId: string,
    userId: string,
    input: { answers: Record<string, unknown>; idempotencyKey?: string },
  ): Promise<{ interaction: AgentInteractionRecord; run?: ChatRunRecord; duplicate: boolean }> {
    const repo = await this.getRepo();
    const existing = await repo.getInteraction(interactionId, userId);
    if (!existing) throw AppError.notFound('Interaction not found');

    if (
      existing.status !== 'pending' &&
      input.idempotencyKey &&
      existing.answerIdempotencyKey === input.idempotencyKey
    ) {
      return { interaction: existing, duplicate: true };
    }
    if (existing.status !== 'pending') {
      throw new AppError(
        409,
        `Interaction is already '${existing.status}'`,
        'INTERACTION_NOT_PENDING',
      );
    }
    if (existing.expiresAt.getTime() < Date.now()) {
      throw new AppError(410, 'Interaction request has expired', 'INTERACTION_EXPIRED');
    }

    const validatedAnswers = validateInteractionAnswers(existing.questions, input.answers);
    const updated = await repo.answerInteractionAtomic(interactionId, userId, {
      answers: validatedAnswers,
      answerIdempotencyKey: input.idempotencyKey ?? null,
      answeredAt: new Date(),
    });
    if (!updated) {
      throw new AppError(409, 'Interaction was already answered', 'INTERACTION_CONFLICT');
    }

    const run = await this.runner.resumeFromInteraction(updated, validatedAnswers);
    return { interaction: updated, run, duplicate: false };
  }
}
