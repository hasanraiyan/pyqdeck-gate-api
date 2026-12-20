import type { Db as MongoDb } from 'mongodb';
import { AGENT_COLLECTIONS } from '@/modules/agent/core/agent.mongo';
import type {
  AgentUsage,
  ChatMessageRecord,
  ChatRunRecord,
  ChatThreadRecord,
  RunStatus,
  StoredAgUiEvent,
} from '@/modules/agent/core/agent.types';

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

  // Messages (fast thread hydration)
  insertMessage(msg: ChatMessageRecord): Promise<void>;
  listMessages(threadId: string): Promise<ChatMessageRecord[]>;

  // Usage metering (async background flush)
  incrementUsage(userId: string, day: string, delta: { turns: number; inputTokens: number; outputTokens: number }): Promise<void>;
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

  async createThread(thread: ChatThreadRecord): Promise<ChatThreadRecord> {
    await this.threads.insertOne(thread);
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
    const result = await this.threads.findOneAndUpdate(
      { _id: threadId, userId, deletedAt: null },
      { $set: { ...patch, updatedAt: new Date() } },
      { returnDocument: 'after' },
    );
    return result ?? null;
  }

  async setThreadActiveRun(
    threadId: string,
    activeRunId: string | null,
    lastSeq?: number,
    state?: Record<string, unknown>,
  ): Promise<void> {
    const update: Record<string, unknown> = { activeRunId, updatedAt: new Date() };
    if (lastSeq !== undefined) update.lastSeq = lastSeq;
    if (state !== undefined) update.state = state;
    await this.threads.updateOne({ _id: threadId }, { $set: update });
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
    const filter: Record<string, unknown> = { status: 'running' };
    if (userId) filter.userId = userId;
    return this.runs.countDocuments(filter);
  }

  async updateRunProgress(runId: string, lastSeq: number): Promise<void> {
    await this.runs.updateOne({ _id: runId }, { $set: { lastSeq } });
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
    await this.events.insertMany(events, { ordered: true });
  }

  async listEventsAfter(runId: string, afterSeq: number): Promise<StoredAgUiEvent[]> {
    return this.events
      .find({ runId, seq: { $gt: afterSeq } })
      .sort({ seq: 1 })
      .toArray();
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
}

/** In-memory repository for DB-free unit/integration tests. */
export class InMemoryAgentRepository implements AgentRepository {
  readonly threads = new Map<string, ChatThreadRecord>();
  readonly runs = new Map<string, ChatRunRecord>();
  readonly events: StoredAgUiEvent[] = [];
  readonly messages: ChatMessageRecord[] = [];
  readonly usage = new Map<string, { turns: number; inputTokens: number; outputTokens: number }>();

  async createThread(thread: ChatThreadRecord): Promise<ChatThreadRecord> {
    this.threads.set(thread._id, { ...thread });
    return thread;
  }

  async getThread(threadId: string, userId: string): Promise<ChatThreadRecord | null> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null) return null;
    return { ...t };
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
    return { items: all.slice(skip, skip + opts.limit).map((t) => ({ ...t })), total: all.length };
  }

  async updateThread(
    threadId: string,
    userId: string,
    patch: Partial<Pick<ChatThreadRecord, 'title' | 'pinned' | 'mode' | 'state'>>,
  ): Promise<ChatThreadRecord | null> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null) return null;
    const next: ChatThreadRecord = { ...t, ...patch, updatedAt: new Date() };
    this.threads.set(threadId, next);
    return { ...next };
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
    if (state !== undefined) t.state = state;
    t.updatedAt = new Date();
  }

  async softDeleteThread(threadId: string, userId: string): Promise<ChatThreadRecord | null> {
    const t = this.threads.get(threadId);
    if (!t || t.userId !== userId || t.deletedAt !== null) return null;
    const now = new Date();
    t.deletedAt = now;
    t.updatedAt = now;
    t.activeRunId = null;
    return { ...t };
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
      if (r.status === 'running' && (!userId || r.userId === userId)) count++;
    }
    return count;
  }

  async updateRunProgress(runId: string, lastSeq: number): Promise<void> {
    const r = this.runs.get(runId);
    if (r) r.lastSeq = lastSeq;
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
      this.events.push({ ...ev });
    }
  }

  async listEventsAfter(runId: string, afterSeq: number): Promise<StoredAgUiEvent[]> {
    return this.events
      .filter((e) => e.runId === runId && e.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq);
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
}
