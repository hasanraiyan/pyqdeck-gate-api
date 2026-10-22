import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '@/db/db';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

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
