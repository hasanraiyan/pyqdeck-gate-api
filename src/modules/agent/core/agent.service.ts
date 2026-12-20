import crypto from 'node:crypto';
import { AppError } from '@/common/errors/app-error';
import { logger } from '@/config/logger';
import type { AgentRegistry } from '@/modules/agent/core/agent.registry';
import type { AgentRepository } from '@/modules/agent/core/agent.repository';
import type { AgentRunner } from '@/modules/agent/core/agent.runner';
import type {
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
  ): Promise<{ thread: ChatThreadRecord; messages: ChatMessageRecord[] }> {
    const repo = await this.getRepo();
    const thread = await repo.getThread(threadId, userId);
    if (!thread) throw AppError.notFound('Thread not found');
    const messages = await repo.listMessages(threadId);
    return { thread, messages };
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

  /** Soft-deletes immediately and purges checkpoints/messages/events asynchronously. */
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

  async cancelRun(runId: string, userId: string): Promise<ChatRunRecord> {
    return this.runner.cancelRun(runId, userId);
  }
}
