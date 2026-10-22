import { PGlite } from '@electric-sql/pglite';
import type { Db } from '@/db/db';
import { migrate } from '@/db/migrate';
import { seed } from '@/db/seed';

/** Wraps PGlite (real Postgres, in-process) as the `Db` the app uses. */
export function pgliteDb(pg: PGlite): Db {
  return {
    query: (text, params) => run(pg, text, params),
    transaction: (fn) =>
      pg.transaction((tx) =>
        fn({
          query: (text, params) => run(tx, text, params),
          transaction: () => Promise.reject(new Error('nested transaction')),
        }),
      ),
  };
}

/** Statements without parameters may hold several commands (a migration file), as with `pg`. */
async function run(
  target: Pick<PGlite, 'query' | 'exec'>,
  text: string,
  params?: unknown[],
): Promise<{ rows: never[] }> {
  if (!params || params.length === 0) {
    const results = await target.exec(text);
    return { rows: (results.at(-1)?.rows ?? []) as never[] };
  }
  const result = await target.query(text, params);
  return { rows: result.rows as never[] };
}

/** A migrated and seeded database with the placeholder content. */
export async function seededDb() {
  const pg = new PGlite();
  const db = pgliteDb(pg);
  await migrate(db);
  await seed(db);
  return { pg, db };
}
