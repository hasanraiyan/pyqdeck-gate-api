import type { Db } from '@/db/db';

/** A build that sent no usable `X-App-Version` (FR-VER-03). */
export const LEGACY = 'legacy';
/** Where versions beyond the cap are counted (NFR-VER-02). */
export const OTHER = 'other';
export const MAX_VERSION_LABELS = 50;
const MAX_ENDPOINT_LABELS = 100;
/** Key of the advisory lock that makes metric flushes take turns. */
const METRICS_LOCK = 730_501;

const PLAIN_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** Only a plain `x.y.z` is kept; anything else, or no header, is `legacy`. */
export function versionLabel(header: unknown): string {
  if (typeof header !== 'string') return LEGACY;
  const value = header.trim();
  return PLAIN_VERSION.test(value) ? value : LEGACY;
}

type Counts = Record<string, number>;
interface Bucket {
  total: number;
  byVersion: Counts;
  byEndpoint: Counts;
}

const emptyBucket = (): Bucket => ({ total: 0, byVersion: {}, byEndpoint: {} });

/** Adds one count, sending a label past the cap to `other`. */
function bump(counts: Counts, label: string, by: number, cap: number) {
  const key = label in counts || Object.keys(counts).length < cap ? label : OTHER;
  counts[key] = (counts[key] ?? 0) + by;
}

function merge(into: Bucket, from: Bucket, versionCap = MAX_VERSION_LABELS) {
  into.total += from.total;
  for (const [k, n] of Object.entries(from.byVersion)) bump(into.byVersion, k, n, versionCap);
  for (const [k, n] of Object.entries(from.byEndpoint)) {
    bump(into.byEndpoint, k, n, MAX_ENDPOINT_LABELS);
  }
}

/**
 * Counts requests per UTC day, per app version and per endpoint, in memory (NFR-VER-01).
 * `flush` adds them to `api_metric_days`; a failed flush keeps them for the next one.
 */
export class ClientVersionStore {
  private pending = new Map<string, Bucket>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  record(version: string, endpoint: string) {
    const day = this.now().toISOString().slice(0, 10);
    const bucket = this.pending.get(day) ?? emptyBucket();
    this.pending.set(day, bucket);
    bucket.total += 1;
    bump(bucket.byVersion, version, 1, MAX_VERSION_LABELS);
    bump(bucket.byEndpoint, endpoint, 1, MAX_ENDPOINT_LABELS);
  }

  /** Requests counted since the last flush. */
  pendingTotal() {
    let n = 0;
    for (const b of this.pending.values()) n += b.total;
    return n;
  }

  /** Adds the pending counts to the database. Returns how many requests were written. */
  async flush(db: Db): Promise<number> {
    const batch = this.pending;
    if (batch.size === 0) return 0;
    this.pending = new Map();
    let written = 0;
    try {
      for (const [day, add] of [...batch]) {
        await db.transaction(async (tx) => {
          // Another instance may flush the same (still empty) day at the same moment, and an
          // empty day has no row to lock. One lock per transaction makes the flushes take turns,
          // so each one reads what the other wrote and adds to it.
          await tx.query('select pg_advisory_xact_lock($1)', [METRICS_LOCK]);
          const { rows } = await tx.query<{
            total: string;
            by_version: Counts;
            by_endpoint: Counts;
          }>(
            `select total::text, by_version, by_endpoint from api_metric_days
             where day = $1 for update`,
            [day],
          );
          const current = rows[0];
          const next: Bucket = current
            ? {
                total: Number(current.total),
                byVersion: { ...current.by_version },
                byEndpoint: { ...current.by_endpoint },
              }
            : emptyBucket();
          merge(next, add);
          await tx.query(
            `insert into api_metric_days (day, total, by_version, by_endpoint, updated_at)
             values ($1, $2, $3, $4, now())
             on conflict (day) do update set total = excluded.total,
               by_version = excluded.by_version, by_endpoint = excluded.by_endpoint,
               updated_at = now()`,
            [day, next.total, JSON.stringify(next.byVersion), JSON.stringify(next.byEndpoint)],
          );
        });
        batch.delete(day);
        written += add.total;
      }
      return written;
    } catch (err) {
      // Keep what was not written, together with anything counted meanwhile.
      for (const [day, add] of batch) {
        const bucket = this.pending.get(day) ?? emptyBucket();
        this.pending.set(day, bucket);
        merge(bucket, add);
      }
      throw err;
    }
  }
}
