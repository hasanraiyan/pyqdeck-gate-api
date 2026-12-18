import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '@/db/db';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

/** Connection-level failures that clear up once a sleeping database wakes up. */
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'EPIPE',
  '08000',
  '08001',
  '08003',
  '08006',
  '57P01',
  '57P02',
  '57P03',
]);

/** Whether [err] (or one of its causes) is a transient connection failure worth retrying. */
export function isTransientConnectionError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const e = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.code === 'string' && TRANSIENT_CODES.has(e.code)) return true;
    if (
      typeof e.message === 'string' &&
      /timeout exceeded when trying to connect|connection terminated|the database system is starting up|the database system is shutting down/i.test(
        e.message,
      )
    ) {
      return true;
    }
    current = e.cause;
  }
  return false;
}

export interface MigrateRetryOptions {
  /** Total tries before giving up. */
  attempts?: number;
  /** Delay before the first retry; doubles on each later retry. */
  baseDelayMs?: number;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

/**
 * Runs [migrate], retrying when the database cannot be reached yet.
 *
 * On free hosting (Render + managed Postgres such as Supabase) the API
 * container wakes from sleep when the first request arrives, and the database
 * connection may time out or drop during that cold start. That must not abort
 * the container start, or Render reports the wake as failed and the app keeps
 * seeing 503s. Migrations run in transactions, so retrying after a dropped
 * connection is safe.
 */
export async function migrateWithRetry(
  db: Db,
  dir = MIGRATIONS_DIR,
  options: MigrateRetryOptions = {},
): Promise<string[]> {
  const attempts = options.attempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await migrate(db, dir);
    } catch (err) {
      if (attempt >= attempts || !isTransientConnectionError(err)) throw err;
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      options.onRetry?.(err, attempt, delayMs);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Runs every `migrations/*.sql` file that has not run yet, in name order. Returns the names it ran. */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  await db.query(
    `create table if not exists schema_migrations (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
  );
  const done = new Set(
    (await db.query<{ name: string }>('select name from schema_migrations')).rows.map(
      (r) => r.name,
    ),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(path.join(dir, file), 'utf8');
    try {
      await db.transaction(async (tx) => {
        await tx.query(sql);
        await tx.query('insert into schema_migrations (name) values ($1)', [file]);
      });
    } catch (err) {
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
    }
    ran.push(file);
  }
  return ran;
}
