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

/** The shared connection pool. Created on first use, so tests without a database still start. */
export function getDb(): Db {
  if (!pool) {
    if (!env.DATABASE_URL) {
      throw new Error('DATABASE_URL is not set');
    }
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: env.DATABASE_POOL_MAX,
      // A sleeping database (Neon) needs a few seconds to wake up.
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
