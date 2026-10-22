import { logger } from '@/config/logger';
import type { Db } from '@/db/db';
import { clearAllCaches } from '@/modules/search/cache';
import type { Embedder } from '@/modules/search/embeddings';
import { syncEmbeddings, type SyncSummary } from '@/modules/search/sync';

export interface EmbedStatus {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  summary?: SyncSummary;
  error?: string;
}

/**
 * Runs the embedding sync inside the server, one run at a time. A second call while
 * one is running joins it instead of starting another. When a run ends, the read
 * caches are cleared so new content shows at once.
 */
export class EmbedJob {
  private current?: Promise<SyncSummary>;
  private last: Omit<EmbedStatus, 'running'> = {};

  constructor(
    private readonly db: Db,
    private readonly embedder: Embedder,
  ) {}

  status(): EmbedStatus {
    return { running: !!this.current, ...this.last };
  }

  /** Starts a run (or joins the running one) and resolves when it ends. */
  run(): Promise<SyncSummary> {
    if (this.current) return this.current;
    const startedAt = new Date().toISOString();
    this.last = { startedAt };
    const job = syncEmbeddings(this.db, this.embedder, (m) => logger.info(`embed: ${m}`))
      .then((summary) => {
        this.last = { startedAt, finishedAt: new Date().toISOString(), summary };
        return summary;
      })
      .catch((err: unknown) => {
        this.last = {
          startedAt,
          finishedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        };
        throw err;
      })
      .finally(() => {
        this.current = undefined;
        clearAllCaches();
      });
    this.current = job;
    return job;
  }

  /** Like `run`, but a failure is logged, not thrown. For timers and fire-and-forget calls. */
  runQuietly(): void {
    this.run().catch((err: unknown) => logger.warn({ err }, 'embed sync failed'));
  }
}

/** Sync at start and/or on an interval, only while the server is up. The timer never keeps it alive. */
export function scheduleEmbedSync(
  job: EmbedJob,
  options: { onStart: boolean; intervalMinutes: number },
): void {
  if (options.onStart) setTimeout(() => job.runQuietly(), 5000).unref();
  if (options.intervalMinutes > 0) {
    setInterval(() => job.runQuietly(), options.intervalMinutes * 60_000).unref();
  }
}
