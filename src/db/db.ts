import { Pool } from 'pg';
import { env } from '@/config/env';

/**
 * The only thing the data layer needs from a database. `pg` implements it in
 * production; PGlite (real Postgres in-process) implements it in tests.
 */
export interface Db {
  query<T extends object = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;

  /** Runs `fn` in one transaction: commits when it returns, rolls back when it throws. */
  transaction<R>(fn: (tx: Db) => Promise<R>): Promise<R>;
}

let pool: Pool | undefined;

/**
 * `pg` warns that `sslmode=require|prefer|verify-ca` will change meaning. It already treats
 * them as `verify-full`, so saying so keeps behaviour and silences the warning.
 */
export function normalizeConnectionString(url: string): string {
  return url.replace(/([?&]sslmode=)(require|prefer|verify-ca)(?=&|$)/, '$1verify-full');
}

/** Advice for a direct (unpooled) database address. `undefined` when there is nothing to say. */
export function connectionHint(url: string): string | undefined {
  const host = /@([^/:?]+)/.exec(url)?.[1] ?? '';
  if (host.endsWith('.neon.tech') && !host.includes('-pooler')) {
    return 'DATABASE_URL is a direct Neon address. Use the "-pooler" connection string for faster connects and fewer connections.';
  }
  if (host.endsWith('.supabase.co') && !host.includes('.pooler.')) {
    return 'DATABASE_URL is a direct Supabase address. Use the Supavisor pooler connection string (host ending in .pooler.supabase.com) for faster connects and fewer connections.';
  }
  return undefined;
}

/**
 * Opens a connection now, so the first request does not pay for waking the database, and
 * keeps it awake while the server runs. The timer never keeps the process alive.
 */
export function warmDb(
  log: { info(msg: string): void; warn(msg: string): void },
  keepAliveMinutes: number,
): void {
  if (!env.DATABASE_URL) return;
  const hint = connectionHint(env.DATABASE_URL);
  if (hint) log.warn(hint);
  const ping = () =>
    getDb()
      .query('select 1')
      .catch((err: unknown) => log.warn(`database ping failed: ${String(err)}`));
  void ping().then(() => log.info('database connection warmed'));
  if (keepAliveMinutes > 0) setInterval(ping, keepAliveMinutes * 60_000).unref();
}

/** The shared connection pool. Created on first use, so tests without a database still start. */
export function getDb(): Db {
  if (!pool) {
    if (!env.DATABASE_URL) {
      throw new Error('DATABASE_URL is not set');
    }
    pool = new Pool({
      connectionString: normalizeConnectionString(env.DATABASE_URL),
      max: env.DATABASE_POOL_MAX,
      // A sleeping or remote database (Neon, Supabase) needs a few seconds to wake up.
      connectionTimeoutMillis: 15_000,
      // Keeps idle sockets alive so a pooled connection is not silently dropped between requests.
      keepAlive: true,
    });
  }
  return wrapPool(pool);
}

function wrapPool(p: Pool): Db {
  return {
    query: (text, params) => p.query(text, params as unknown[]),
    async transaction(fn) {
      const client = await p.connect();
      const tx = {
        query: (text: string, params?: unknown[]) => client.query(text, params),
        transaction: <R>(inner: (t: Db) => Promise<R>) => inner(tx as Db),
      } as Db;
      try {
        await client.query('begin');
        const result = await fn(tx);
        await client.query('commit');
        return result;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

export async function closeDb() {
  await pool?.end();
  pool = undefined;
}
