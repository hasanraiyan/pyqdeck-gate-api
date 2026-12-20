import { logger } from '@/config/logger';
import type { AgentRepository } from '@/modules/agent/core/agent.repository';
import type { AgentUsage, UsageMeter } from '@/modules/agent/core/agent.types';

function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Non-blocking usage meter that batches turns and token counts in memory
 * and flushes asynchronously to the repository.
 *
 * Credits/quota enforcement policy is intentionally deferred — `canStartRun`
 * always allows runs until the product defines credit rules.
 */
export class AsyncUsageMeter implements UsageMeter {
  private readonly pending = new Map<
    string,
    { userId: string; day: string; turns: number; inputTokens: number; outputTokens: number }
  >();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly getRepo: () => Promise<AgentRepository>,
    flushIntervalMs = 30_000,
  ) {
    if (flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush().catch((err: unknown) =>
          logger.warn({ err }, 'agent usage flush failed'),
        );
      }, flushIntervalMs);
      this.timer.unref();
    }
  }

  async canStartRun(): Promise<{ allowed: boolean; reason?: string }> {
    return { allowed: true };
  }

  recordTurnAsync(userId: string): void {
    const day = utcDay();
    const key = `${userId}:${day}`;
    const entry = this.pending.get(key) ?? {
      userId,
      day,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    entry.turns += 1;
    this.pending.set(key, entry);
  }

  recordUsageAsync(userId: string, usage: AgentUsage): void {
    const day = utcDay();
    const key = `${userId}:${day}`;
    const entry = this.pending.get(key) ?? {
      userId,
      day,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    entry.inputTokens += usage.inputTokens;
    entry.outputTokens += usage.outputTokens;
    this.pending.set(key, entry);
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.values()];
    this.pending.clear();
    const repo = await this.getRepo();
    for (const item of batch) {
      try {
        await repo.incrementUsage(item.userId, item.day, {
          turns: item.turns,
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
        });
      } catch (err) {
        logger.warn({ err, userId: item.userId, day: item.day }, 'usage flush item failed');
      }
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
