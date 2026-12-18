import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import type { Db } from '@/db/db';
import { isTransientConnectionError, migrateWithRetry } from '@/db/migrate';
import { pgliteDb } from './test-db';

/** Wraps [db] so its first [failures] operations throw [error]. */
function flakyDb(db: Db, failures: number, error: () => Error) {
  let remaining = failures;
  let calls = 0;
  const wrap = (inner: Db): Db => ({
    query: async (text, params) => {
      calls++;
      if (remaining > 0) {
        remaining--;
        throw error();
      }
      return inner.query(text, params);
    },
    transaction: async (fn) => {
      calls++;
      if (remaining > 0) {
        remaining--;
        throw error();
      }
      return inner.transaction((tx) => fn(wrap(tx)));
    },
  });
  return { db: wrap(db), calls: () => calls };
}

describe('isTransientConnectionError', () => {
  it('recognises connection codes and wake-up messages, including wrapped causes', () => {
    expect(isTransientConnectionError(Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }))).toBe(
      true,
    );
    expect(isTransientConnectionError(new Error('timeout exceeded when trying to connect'))).toBe(
      true,
    );
    expect(
      isTransientConnectionError(
        new Error('outer', { cause: Object.assign(new Error('inner'), { code: 'ECONNRESET' }) }),
      ),
    ).toBe(true);
  });

  it('ignores SQL and migration errors', () => {
    expect(isTransientConnectionError(new Error('syntax error at or near "x"'))).toBe(false);
    expect(
      isTransientConnectionError(
        Object.assign(new Error('duplicate column'), { code: '42701' }),
      ),
    ).toBe(false);
  });
});

describe('migrateWithRetry', () => {
  it('retries while a sleeping database wakes up, then applies migrations', async () => {
    const pg = new PGlite();
    const flaky = flakyDb(
      pgliteDb(pg),
      2,
      () => new Error('timeout exceeded when trying to connect'),
    );
    const retries: number[] = [];

    const ran = await migrateWithRetry(flaky.db, undefined, {
      attempts: 5,
      baseDelayMs: 1,
      onRetry: (_err, attempt) => retries.push(attempt),
    });

    expect(ran).toContain('001_init.sql');
    expect(retries).toEqual([1, 2]);
    expect(flaky.calls()).toBeGreaterThan(2);
  }, 20_000);

  it('does not retry a real migration error', async () => {
    const pg = new PGlite();
    const flaky = flakyDb(pgliteDb(pg), 1, () => new Error('syntax error at or near "x"'));

    await expect(
      migrateWithRetry(flaky.db, undefined, { attempts: 5, baseDelayMs: 1 }),
    ).rejects.toThrow('syntax error');
    expect(flaky.calls()).toBe(1);
  }, 20_000);
});
