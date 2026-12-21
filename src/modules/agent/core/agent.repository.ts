import type { Db as MongoDb } from 'mongodb';
import { AGENT_COLLECTIONS } from '@/modules/agent/core/agent.mongo';
import type {
  AgentApprovalRecord,
  AgentInteractionRecord,
  AgentUsage,
  ApprovalDecisionPayload,
  ApprovalStatus,
  ChatMessageRecord,
  ChatRunRecord,
  ChatThreadRecord,
  RunStatus,
  StoredAgUiEvent,
} from '@/modules/agent/core/agent.types';

export interface EventBounds {
  earliestSeq: number | null;
  latestSeq: number | null;
}

export interface AgentRepository {
  // Threads
  createThread(thread: ChatThreadRecord): Promise<ChatThreadRecord>;
  getThread(threadId: string, userId: string): Promise<ChatThreadRecord | null>;
  listThreads(
    userId: string,
    opts: { agentId?: string; page: number; limit: number },
  ): Promise<{ items: ChatThreadRecord[]; total: number }>;
  updateThread(
    threadId: string,
    userId: string,
    patch: Partial<Pick<ChatThreadRecord, 'title' | 'pinned' | 'mode' | 'state'>>,
  ): Promise<ChatThreadRecord | null>;
  /** Atomically claims a thread with no active run (Issue #12 concurrency fix). */
  claimThreadRun(
    threadId: string,
    userId: string,
    runId: string,
    state?: Record<string, unknown>,
  ): Promise<boolean>;
  setThreadActiveRun(
    threadId: string,
    activeRunId: string | null,
    lastSeq?: number,
    state?: Record<string, unknown>,
  ): Promise<void>;
  softDeleteThread(threadId: string, userId: string): Promise<ChatThreadRecord | null>;
  purgeThreadData(threadId: string): Promise<void>;

  // Runs
  createRun(run: ChatRunRecord): Promise<ChatRunRecord>;
  getRun(runId: string, userId: string): Promise<ChatRunRecord | null>;
  findRunByClientRequestId(threadId: string, clientRequestId: string): Promise<ChatRunRecord | null>;
  countActiveRuns(userId?: string): Promise<number>;
  updateRunProgress(runId: string, lastSeq: number): Promise<void>;
  setRunStatus(runId: string, status: RunStatus, lastSeq?: number): Promise<void>;
  finishRun(
    runId: string,
    patch: {
      status: Exclude<RunStatus, 'running'>;
      lastSeq: number;
      usage: AgentUsage;
      error: { code: string; message: string } | null;
      finishedAt: Date;
    },
  ): Promise<void>;
  recoverStaleRuns(olderThan: Date): Promise<number>;

  // Events (replay log)
  appendEvents(events: StoredAgUiEvent[]): Promise<void>;
  listEventsAfter(runId: string, afterSeq: number): Promise<StoredAgUiEvent[]>;
  getEventBounds(runId: string): Promise<EventBounds>;

  // Messages (fast thread hydration)
  insertMessage(msg: ChatMessageRecord): Promise<void>;
  listMessages(threadId: string): Promise<ChatMessageRecord[]>;

  // Usage metering (async background flush)
  incrementUsage(
    userId: string,
    day: string,
    delta: { turns: number; inputTokens: number; outputTokens: number },
  ): Promise<void>;

  // Issue #13: Durable HITL Approvals
  createApproval(approval: AgentApprovalRecord): Promise<AgentApprovalRecord>;
  getApproval(approvalId: string, userId: string): Promise<AgentApprovalRecord | null>;
  listPendingApprovals(threadId: string, userId: string): Promise<AgentApprovalRecord[]>;
  listResolvedApprovals?(threadId: string, userId: string): Promise<AgentApprovalRecord[]>;
  resolveApprovalAtomic(
    approvalId: string,
    userId: string,
    patch: {
      status: Exclude<ApprovalStatus, 'pending'>;
      decision: ApprovalDecisionPayload;
      decisionBy: string;
      decisionIdempotencyKey: string | null;
      resolvedAt: Date;
    },
  ): Promise<AgentApprovalRecord | null>;
  cancelPendingApprovalsForRun(runId: string): Promise<void>;

  // Issue #14: Durable Ask User Question Interactions
  createInteraction(interaction: AgentInteractionRecord): Promise<AgentInteractionRecord>;
  getInteraction(interactionId: string, userId: string): Promise<AgentInteractionRecord | null>;
  listPendingInteractions(threadId: string, userId: string): Promise<AgentInteractionRecord[]>;
  listResolvedInteractions?(threadId: string, userId: string): Promise<AgentInteractionRecord[]>;
  answerInteractionAtomic(
    interactionId: string,
    userId: string,
    patch: {
      answers: Record<string, unknown>;
      answerIdempotencyKey: string | null;
      answeredAt: Date;
    },
  ): Promise<AgentInteractionRecord | null>;
  cancelPendingInteractionsForRun(runId: string): Promise<void>;

  // Parallel thread title SHA-256 cache (L2)
  getCachedTitle?(hash: string): Promise<string | null>;
  setCachedTitle?(hash: string, title: string, ttlMs?: number): Promise<void>;
}

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code: unknown }).code === 11000,
  );
}

/** MongoDB-backed implementation used in production/dev when MONGODB_URI is set. */
export class MongoAgentRepository implements AgentRepository {
  constructor(private readonly db: MongoDb) {}

  private get threads() {
    return this.db.collection<ChatThreadRecord>(AGENT_COLLECTIONS.threads);
  }
  private get runs() {
    return this.db.collection<ChatRunRecord>(AGENT_COLLECTIONS.runs);
  }
  private get events() {
    return this.db.collection<StoredAgUiEvent>(AGENT_COLLECTIONS.runEvents);
  }
  private get messages() {
    return this.db.collection<ChatMessageRecord>(AGENT_COLLECTIONS.messages);
  }
  private get usageDays() {
    return this.db.collection(AGENT_COLLECTIONS.usageDays);
  }
  private get approvals() {
    return this.db.collection<AgentApprovalRecord>(AGENT_COLLECTIONS.approvals);
  }
  private get interactions() {
    return this.db.collection<AgentInteractionRecord>(AGENT_COLLECTIONS.interactions);
  }
  private get titleCache() {
    return this.db.collection<{
      _id: string;
      title: string;
      createdAt: Date;
      updatedAt: Date;
      expiresAt: Date;
    }>(AGENT_COLLECTIONS.titleCache);
  }

  async createThread(thread: ChatThreadRecord): Promise<ChatThreadRecord> {
    await this.threads.insertOne({ ...thread, stateVersion: thread.stateVersion ?? 0 });
    return thread;
  }

  async getThread(threadId: string, userId: string): Promise<ChatThreadRecord | null> {
    return this.threads.findOne({ _id: threadId, userId, deletedAt: null });
  }

  async listThreads(
    userId: string,
    opts: { agentId?: string; page: number; limit: number },
  ): Promise<{ items: ChatThreadRecord[]; total: number }> {
    const filter: Record<string, unknown> = { userId, deletedAt: null };
    if (opts.agentId) filter.agentId = opts.agentId;
    const skip = (opts.page - 1) * opts.limit;
    const [items, total] = await Promise.all([
      this.threads
        .find(filter)
        .sort({ pinned: -1, updatedAt: -1 })
        .skip(skip)
        .limit(opts.limit)
        .toArray(),
      this.threads.countDocuments(filter),
    ]);
    return { items, total };
  }

  async updateThread(
    threadId: string,
    userId: string,
    patch: Partial<Pick<ChatThreadRecord, 'title' | 'pinned' | 'mode' | 'state'>>,
  ): Promise<ChatThreadRecord | null> {
    const update: Record<string, unknown> = {
      $set: { ...patch, updatedAt: new Date() },
    };
    if (patch.state !== undefined) {
      update.$inc = { stateVersion: 1 };
    }
    const result = await this.threads.findOneAndUpdate(
      { _id: threadId, userId, deletedAt: null },
      update,
      { returnDocument: 'after' },
    );
    return result ?? null;
  }

  async claimThreadRun(
    threadId: string,
    userId: string,
    runId: string,
    state?: Record<string, unknown>,
  ): Promise<boolean> {
    const set: Record<string, unknown> = { activeRunId: runId, updatedAt: new Date() };
    if (state !== undefined) set.state = state;
    const res = await this.threads.findOneAndUpdate(
      { _id: threadId, userId, deletedAt: null, activeRunId: null },
      { $set: set },
      { returnDocument: 'after' },
    );
    return res !== null;
  }

  async setThreadActiveRun(
    threadId: string,
    activeRunId: string | null,
    lastSeq?: number,
    state?: Record<string, unknown>,
  ): Promise<void> {
    const set: Record<string, unknown> = { activeRunId, updatedAt: new Date() };
    if (lastSeq !== undefined) set.lastSeq = lastSeq;
    if (state !== undefined) set.state = state;
    const update: Record<string, unknown> = { $set: set };
    if (state !== undefined) update.$inc = { stateVersion: 1 };
    await this.threads.updateOne({ _id: threadId }, update);
  }

  async softDeleteThread(threadId: string, userId: string): Promise<ChatThreadRecord | null> {
    const now = new Date();
    const result = await this.threads.findOneAndUpdate(
      { _id: threadId, userId, deletedAt: null },
      { $set: { deletedAt: now, updatedAt: now, activeRunId: null } },
      { returnDocument: 'after' },
    );
    return result ?? null;
  }

  async purgeThreadData(threadId: string): Promise<void> {
    await Promise.all([
      this.messages.deleteMany({ threadId }),
      this.events.deleteMany({ threadId }),
      this.runs.deleteMany({ threadId }),
      this.approvals.deleteMany({ threadId }),
      this.interactions.deleteMany({ threadId }),
      this.db.collection('checkpoints').deleteMany({ thread_id: threadId }),
      this.db.collection('checkpoint_writes').deleteMany({ thread_id: threadId }),
    ]);
  }

  async createRun(run: ChatRunRecord): Promise<ChatRunRecord> {
    await this.runs.insertOne(run);
    return run;
  }

  async getRun(runId: string, userId: string): Promise<ChatRunRecord | null> {
    return this.runs.findOne({ _id: runId, userId });
  }

  async findRunByClientRequestId(
    threadId: string,
    clientRequestId: string,
  ): Promise<ChatRunRecord | null> {
    return this.runs.findOne({ threadId, clientRequestId });
  }

  async countActiveRuns(userId?: string): Promise<number> {
    const filter: Record<string, unknown> = {
      status: { $in: ['running', 'waiting_for_approval', 'waiting_for_input'] },
    };
    if (userId) filter.userId = userId;
    return this.runs.countDocuments(filter);
  }

  async updateRunProgress(runId: string, lastSeq: number): Promise<void> {
    await this.runs.updateOne({ _id: runId }, { $set: { lastSeq } });
  }

  async setRunStatus(runId: string, status: RunStatus, lastSeq?: number): Promise<void> {
    const set: Record<string, unknown> = { status };
    if (lastSeq !== undefined) set.lastSeq = lastSeq;
    await this.runs.updateOne({ _id: runId }, { $set: set });
  }

  async finishRun(
    runId: string,
    patch: {
      status: Exclude<RunStatus, 'running'>;
      lastSeq: number;
      usage: AgentUsage;
      error: { code: string; message: string } | null;
      finishedAt: Date;
    },
  ): Promise<void> {
    await this.runs.updateOne({ _id: runId }, { $set: patch });
  }

  async recoverStaleRuns(olderThan: Date): Promise<number> {
    const stale = await this.runs
      .find({ status: 'running', startedAt: { $lt: olderThan } })
      .toArray();
    if (stale.length === 0) return 0;
    const now = new Date();
    const ids = stale.map((r) => r._id);
    const threadIds = [...new Set(stale.map((r) => r.threadId))];
    await Promise.all([
      this.runs.updateMany(
        { _id: { $in: ids }, status: 'running' },
        {
          $set: {
            status: 'failed',
            finishedAt: now,
            error: { code: 'SERVER_RESTARTED', message: 'Run interrupted by server restart' },
          },
        },
      ),
      this.threads.updateMany(
        { _id: { $in: threadIds }, activeRunId: { $in: ids } },
        { $set: { activeRunId: null, updatedAt: now } },
      ),
    ]);
    return stale.length;
  }

  async appendEvents(events: StoredAgUiEvent[]): Promise<void> {
    if (events.length === 0) return;
    try {
      await this.events.insertMany(events, { ordered: false });
    } catch (err) {
      // Idempotent retry: ignore duplicate (runId, seq) errors only.
      if (!isDuplicateKeyError(err)) throw err;
    }
  }

  async listEventsAfter(runId: string, afterSeq: number): Promise<StoredAgUiEvent[]> {
    return this.events
      .find({ runId, seq: { $gt: afterSeq } })
      .sort({ seq: 1 })
      .toArray();
  }

  async getEventBounds(runId: string): Promise<EventBounds> {
    const [first, last] = await Promise.all([
      this.events.find({ runId }).sort({ seq: 1 }).limit(1).toArray(),
      this.events.find({ runId }).sort({ seq: -1 }).limit(1).toArray(),
    ]);
    return {
      earliestSeq: first[0]?.seq ?? null,
      latestSeq: last[0]?.seq ?? null,
    };
  }

  async insertMessage(msg: ChatMessageRecord): Promise<void> {
    await this.messages.insertOne(msg);
  }

  async listMessages(threadId: string): Promise<ChatMessageRecord[]> {
    return this.messages.find({ threadId }).sort({ createdAt: 1 }).toArray();
  }

  async incrementUsage(
    userId: string,
    day: string,
    delta: { turns: number; inputTokens: number; outputTokens: number },
  ): Promise<void> {
    await this.usageDays.updateOne(
      { userId, day },
      {
        $inc: {
          turns: delta.turns,
          inputTokens: delta.inputTokens,
          outputTokens: delta.outputTokens,
        },
        $set: { updatedAt: new Date() },
      },
      { upsert: true },
    );
  }

  async createApproval(approval: AgentApprovalRecord): Promise<AgentApprovalRecord> {
    await this.approvals.insertOne(approval);
    return approval;
  }

  async getApproval(approvalId: string, userId: string): Promise<AgentApprovalRecord | null> {
    return this.approvals.findOne({ _id: approvalId, userId });
  }

  async listPendingApprovals(threadId: string, userId: string): Promise<AgentApprovalRecord[]> {
    return this.approvals
      .find({ threadId, userId, status: 'pending' })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async listResolvedApprovals(threadId: string, userId: string): Promise<AgentApprovalRecord[]> {
    return this.approvals
      .find({ threadId, userId, status: { $ne: 'pending' } })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async resolveApprovalAtomic(
    approvalId: string,
    userId: string,
    patch: {
      status: Exclude<ApprovalStatus, 'pending'>;
      decision: ApprovalDecisionPayload;
      decisionBy: string;
      decisionIdempotencyKey: string | null;
      resolvedAt: Date;
    },
  ): Promise<AgentApprovalRecord | null> {
    const res = await this.approvals.findOneAndUpdate(
      { _id: approvalId, userId, status: 'pending' },
      { $set: patch },
      { returnDocument: 'after' },
    );
    return res ?? null;
  }

  async cancelPendingApprovalsForRun(runId: string): Promise<void> {
    await this.approvals.updateMany(
      { runId, status: 'pending' },
      { $set: { status: 'cancelled', resolvedAt: new Date() } },
    );
  }

  async createInteraction(interaction: AgentInteractionRecord): Promise<AgentInteractionRecord> {
    await this.interactions.insertOne(interaction);
    return interaction;
  }

  async getInteraction(
    interactionId: string,
    userId: string,
  ): Promise<AgentInteractionRecord | null> {
    return this.interactions.findOne({ _id: interactionId, userId });
  }

  async listPendingInteractions(
    threadId: string,
    userId: string,
  ): Promise<AgentInteractionRecord[]> {
    return this.interactions
      .find({ threadId, userId, status: 'pending' })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async listResolvedInteractions(
    threadId: string,
    userId: string,
  ): Promise<AgentInteractionRecord[]> {
    return this.interactions
      .find({ threadId, userId, status: { $ne: 'pending' } })
      .sort({ createdAt: 1 })
      .toArray();
  }

  async answerInteractionAtomic(
    interactionId: string,
    userId: string,
    patch: {
      answers: Record<string, unknown>;
      answerIdempotencyKey: string | null;
      answeredAt: Date;
    },
  ): Promise<AgentInteractionRecord | null> {
    const res = await this.interactions.findOneAndUpdate(
      { _id: interactionId, userId, status: 'pending' },
      { $set: { ...patch, status: 'answered' } },
      { returnDocument: 'after' },
    );
    return res ?? null;
  }

  async cancelPendingInteractionsForRun(runId: string): Promise<void> {
    await this.interactions.updateMany(
      { runId, status: 'pending' },
      { $set: { status: 'cancelled', answeredAt: new Date() } },
    );
  }

  async getCachedTitle(hash: string): Promise<string | null> {
    const doc = await this.titleCache.findOne({ _id: hash, expiresAt: { $gt: new Date() } });
    return doc?.title ?? null;
  }

  async setCachedTitle(
    hash: string,
    title: string,
    ttlMs = 30 * 24 * 60 * 60 * 1000,
  ): Promise<void> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    await this.titleCache.updateOne(
      { _id: hash },
      {
        $set: { title, updatedAt: now, expiresAt },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
  }
}

/** In-memory repository for DB-free unit/integration tests. */
export class InMemoryAgentRepository implements AgentRepository {
  readonly threads = new Map<string, ChatThreadRecord>();
  readonly runs = new Map<string, ChatRunRecord>();
  readonly events: StoredAgUiEvent[] = [];
  readonly messages: ChatMessageRecord[] = [];
  readonly approvals = new Map<string, AgentApprovalRecord>();
  readonly interactions = new Map<string, AgentInteractionRecord>();
  readonly titleCache = new Map<string, { title: string; expiresAt: number }>();
  readonly usage = new Map<string, { turns: number; inputTokens: number; outputTokens: number }>();

  async createThread(thread: ChatThreadRecord): Promise<ChatThreadRecord> {
    this.threads.set(thread._id, {
      ...thread,
      state: structuredClone(thread.state),
      stateVersion: thread.stateVersion ?? 0,
    });
    return thread;
  }

  async getThread(threadId: string, userId: string): Promise<ChatThreadRecord | null> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null) return null;
    return { ...t, state: structuredClone(t.state) };
  }

  async listThreads(
    userId: string,
    opts: { agentId?: string; page: number; limit: number },
  ): Promise<{ items: ChatThreadRecord[]; total: number }> {
    const all = [...this.threads.values()]
      .filter((t) => t.userId === userId && t.deletedAt === null)
      .filter((t) => (!opts.agentId ? true : t.agentId === opts.agentId))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.getTime() - a.updatedAt.getTime();
      });
    const skip = (opts.page - 1) * opts.limit;
    return {
      items: all.slice(skip, skip + opts.limit).map((t) => ({
        ...t,
        state: structuredClone(t.state),
      })),
      total: all.length,
    };
  }

  async updateThread(
    threadId: string,
    userId: string,
    patch: Partial<Pick<ChatThreadRecord, 'title' | 'pinned' | 'mode' | 'state'>>,
  ): Promise<ChatThreadRecord | null> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null) return null;
    const next: ChatThreadRecord = {
      ...t,
      ...patch,
      state: patch.state !== undefined ? structuredClone(patch.state) : structuredClone(t.state),
      stateVersion: patch.state !== undefined ? (t.stateVersion ?? 0) + 1 : (t.stateVersion ?? 0),
      updatedAt: new Date(),
    };
    this.threads.set(threadId, next);
    return { ...next, state: structuredClone(next.state) };
  }

  async claimThreadRun(
    threadId: string,
    userId: string,
    runId: string,
    state?: Record<string, unknown>,
  ): Promise<boolean> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null || t.activeRunId !== null) {
      return false;
    }
    t.activeRunId = runId;
    if (state !== undefined) t.state = structuredClone(state);
    t.updatedAt = new Date();
    return true;
  }

  async setThreadActiveRun(
    threadId: string,
    activeRunId: string | null,
    lastSeq?: number,
    state?: Record<string, unknown>,
  ): Promise<void> {
    const t = this.threads.get(threadId);
    if (!t) return;
    t.activeRunId = activeRunId;
    if (lastSeq !== undefined) t.lastSeq = lastSeq;
    if (state !== undefined) {
      t.state = structuredClone(state);
      t.stateVersion = (t.stateVersion ?? 0) + 1;
    }
    t.updatedAt = new Date();
  }

  async softDeleteThread(threadId: string, userId: string): Promise<ChatThreadRecord | null> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null) return null;
    const now = new Date();
    t.deletedAt = now;
    t.updatedAt = now;
    t.activeRunId = null;
    return { ...t, state: structuredClone(t.state) };
  }

  async purgeThreadData(threadId: string): Promise<void> {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i]?.threadId === threadId) this.messages.splice(i, 1);
    }
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i]?.threadId === threadId) this.events.splice(i, 1);
    }
    for (const [id, run] of this.runs.entries()) {
      if (run.threadId === threadId) this.runs.delete(id);
    }
    for (const [id, a] of this.approvals.entries()) {
      if (a.threadId === threadId) this.approvals.delete(id);
    }
    for (const [id, inter] of this.interactions.entries()) {
      if (inter.threadId === threadId) this.interactions.delete(id);
    }
  }

  async createRun(run: ChatRunRecord): Promise<ChatRunRecord> {
    this.runs.set(run._id, { ...run, usage: { ...run.usage } });
    return run;
  }

  async getRun(runId: string, userId: string): Promise<ChatRunRecord | null> {
    const r = this.runs.get(runId);
    if (!r || r.userId !== userId) return null;
    return { ...r, usage: { ...r.usage } };
  }

  async findRunByClientRequestId(
    threadId: string,
    clientRequestId: string,
  ): Promise<ChatRunRecord | null> {
    for (const r of this.runs.values()) {
      if (r.threadId === threadId && r.clientRequestId === clientRequestId) {
        return { ...r, usage: { ...r.usage } };
      }
    }
    return null;
  }

  async countActiveRuns(userId?: string): Promise<number> {
    let count = 0;
    for (const r of this.runs.values()) {
      if (
        (r.status === 'running' ||
          r.status === 'waiting_for_approval' ||
          r.status === 'waiting_for_input') &&
        (!userId || r.userId === userId)
      ) {
        count++;
      }
    }
    return count;
  }

  async updateRunProgress(runId: string, lastSeq: number): Promise<void> {
    const r = this.runs.get(runId);
    if (r) r.lastSeq = lastSeq;
  }

  async setRunStatus(runId: string, status: RunStatus, lastSeq?: number): Promise<void> {
    const r = this.runs.get(runId);
    if (!r) return;
    r.status = status;
    if (lastSeq !== undefined) r.lastSeq = lastSeq;
  }

  async finishRun(
    runId: string,
    patch: {
      status: Exclude<RunStatus, 'running'>;
      lastSeq: number;
      usage: AgentUsage;
      error: { code: string; message: string } | null;
      finishedAt: Date;
    },
  ): Promise<void> {
    const r = this.runs.get(runId);
    if (!r) return;
    r.status = patch.status;
    r.lastSeq = patch.lastSeq;
    r.usage = { ...patch.usage };
    r.error = patch.error;
    r.finishedAt = patch.finishedAt;
  }

  async recoverStaleRuns(olderThan: Date): Promise<number> {
    const now = new Date();
    let count = 0;
    for (const r of this.runs.values()) {
      if (r.status === 'running' && r.startedAt.getTime() < olderThan.getTime()) {
        r.status = 'failed';
        r.finishedAt = now;
        r.error = { code: 'SERVER_RESTARTED', message: 'Run interrupted by server restart' };
        const t = this.threads.get(r.threadId);
        if (t && t.activeRunId === r._id) {
          t.activeRunId = null;
          t.updatedAt = now;
        }
        count++;
      }
    }
    return count;
  }

  async appendEvents(events: StoredAgUiEvent[]): Promise<void> {
    for (const ev of events) {
      const exists = this.events.some((e) => e.runId === ev.runId && e.seq === ev.seq);
      if (!exists) this.events.push({ ...ev });
    }
  }

  async listEventsAfter(runId: string, afterSeq: number): Promise<StoredAgUiEvent[]> {
    return this.events
      .filter((e) => e.runId === runId && e.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq);
  }

  async getEventBounds(runId: string): Promise<EventBounds> {
    const matching = this.events.filter((e) => e.runId === runId).sort((a, b) => a.seq - b.seq);
    if (matching.length === 0) return { earliestSeq: null, latestSeq: null };
    return {
      earliestSeq: matching[0]!.seq,
      latestSeq: matching[matching.length - 1]!.seq,
    };
  }

  async insertMessage(msg: ChatMessageRecord): Promise<void> {
    this.messages.push({ ...msg, uiBlocks: [...msg.uiBlocks] });
  }

  async listMessages(threadId: string): Promise<ChatMessageRecord[]> {
    return this.messages
      .filter((m) => m.threadId === threadId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async incrementUsage(
    userId: string,
    day: string,
    delta: { turns: number; inputTokens: number; outputTokens: number },
  ): Promise<void> {
    const key = `${userId}:${day}`;
    const prev = this.usage.get(key) ?? { turns: 0, inputTokens: 0, outputTokens: 0 };
    this.usage.set(key, {
      turns: prev.turns + delta.turns,
      inputTokens: prev.inputTokens + delta.inputTokens,
      outputTokens: prev.outputTokens + delta.outputTokens,
    });
  }

  async createApproval(approval: AgentApprovalRecord): Promise<AgentApprovalRecord> {
    this.approvals.set(approval._id, structuredClone(approval));
    return approval;
  }

  async getApproval(approvalId: string, userId: string): Promise<AgentApprovalRecord | null> {
    const a = this.approvals.get(approvalId);
    if (!a || a.userId !== userId) return null;
    return structuredClone(a);
  }

  async listPendingApprovals(threadId: string, userId: string): Promise<AgentApprovalRecord[]> {
    return [...this.approvals.values()]
      .filter((a) => a.threadId === threadId && a.userId === userId && a.status === 'pending')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((a) => structuredClone(a));
  }

  async listResolvedApprovals(threadId: string, userId: string): Promise<AgentApprovalRecord[]> {
    return [...this.approvals.values()]
      .filter((a) => a.threadId === threadId && a.userId === userId && a.status !== 'pending')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((a) => structuredClone(a));
  }

  async resolveApprovalAtomic(
    approvalId: string,
    userId: string,
    patch: {
      status: Exclude<ApprovalStatus, 'pending'>;
      decision: ApprovalDecisionPayload;
      decisionBy: string;
      decisionIdempotencyKey: string | null;
      resolvedAt: Date;
    },
  ): Promise<AgentApprovalRecord | null> {
    const a = this.approvals.get(approvalId);
    if (!a || a.userId !== userId || a.status !== 'pending') return null;
    a.status = patch.status;
    a.decision = structuredClone(patch.decision);
    a.decisionBy = patch.decisionBy;
    a.decisionIdempotencyKey = patch.decisionIdempotencyKey;
    a.resolvedAt = patch.resolvedAt;
    return structuredClone(a);
  }

  async cancelPendingApprovalsForRun(runId: string): Promise<void> {
    const now = new Date();
    for (const a of this.approvals.values()) {
      if (a.runId === runId && a.status === 'pending') {
        a.status = 'cancelled';
        a.resolvedAt = now;
      }
    }
  }

  async createInteraction(interaction: AgentInteractionRecord): Promise<AgentInteractionRecord> {
    this.interactions.set(interaction._id, structuredClone(interaction));
    return interaction;
  }

  async getInteraction(
    interactionId: string,
    userId: string,
  ): Promise<AgentInteractionRecord | null> {
    const i = this.interactions.get(interactionId);
    if (!i || i.userId !== userId) return null;
    return structuredClone(i);
  }

  async listPendingInteractions(
    threadId: string,
    userId: string,
  ): Promise<AgentInteractionRecord[]> {
    return [...this.interactions.values()]
      .filter((i) => i.threadId === threadId && i.userId === userId && i.status === 'pending')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((i) => structuredClone(i));
  }

  async listResolvedInteractions(
    threadId: string,
    userId: string,
  ): Promise<AgentInteractionRecord[]> {
    return [...this.interactions.values()]
      .filter((i) => i.threadId === threadId && i.userId === userId && i.status !== 'pending')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((i) => structuredClone(i));
  }

  async answerInteractionAtomic(
    interactionId: string,
    userId: string,
    patch: {
      answers: Record<string, unknown>;
      answerIdempotencyKey: string | null;
      answeredAt: Date;
    },
  ): Promise<AgentInteractionRecord | null> {
    const i = this.interactions.get(interactionId);
    if (!i || i.userId !== userId || i.status !== 'pending') return null;
    i.status = 'answered';
    i.answers = structuredClone(patch.answers);
    i.answerIdempotencyKey = patch.answerIdempotencyKey;
    i.answeredAt = patch.answeredAt;
    return structuredClone(i);
  }

  async cancelPendingInteractionsForRun(runId: string): Promise<void> {
    const now = new Date();
    for (const i of this.interactions.values()) {
      if (i.runId === runId && i.status === 'pending') {
        i.status = 'cancelled';
        i.answeredAt = now;
      }
    }
  }

  async getCachedTitle(hash: string): Promise<string | null> {
    const entry = this.titleCache.get(hash);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.titleCache.delete(hash);
      return null;
    }
    return entry.title;
  }

  async setCachedTitle(
    hash: string,
    title: string,
    ttlMs = 30 * 24 * 60 * 60 * 1000,
  ): Promise<void> {
    this.titleCache.set(hash, { title, expiresAt: Date.now() + ttlMs });
  }
}
