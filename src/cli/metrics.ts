import type { Db } from '@/db/db';
import { LEGACY, OTHER } from '@/common/metrics/client-version-store';

export interface MetricsSummary {
  days: { day: string; total: number; byVersion: Record<string, number> }[];
  byVersion: { version: string; requests: number }[];
  total: number;
  legacyShare: number;
}

const parts = (v: string) => v.split('.').map(Number);

/** Newest version first; `other` and `legacy` come last. */
function newestFirst(a: string, b: string) {
  const rank = (v: string) => (v === LEGACY ? 2 : v === OTHER ? 1 : 0);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((y[i] ?? 0) !== (x[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
}

/** The last `days` days of counts, per day and per app version (FR-VER-06). */
export async function readMetrics(db: Db, days = 7): Promise<MetricsSummary> {
  const { rows } = await db.query<{
    day: string;
    total: string;
    by_version: Record<string, number>;
  }>(
    `select day::text, total::text, by_version from api_metric_days
     where day > (now() at time zone 'utc')::date - $1::int order by day desc`,
    [Math.max(1, days)],
  );
  const perDay = rows.map((r) => ({
    day: r.day,
    total: Number(r.total),
    byVersion: r.by_version,
  }));
  const sums: Record<string, number> = {};
  for (const d of perDay) {
    for (const [v, n] of Object.entries(d.byVersion)) sums[v] = (sums[v] ?? 0) + n;
  }
  const total = perDay.reduce((n, d) => n + d.total, 0);
  return {
    days: perDay,
    byVersion: Object.keys(sums)
      .sort(newestFirst)
      .map((version) => ({ version, requests: sums[version]! })),
    total,
    legacyShare: total === 0 ? 0 : (sums[LEGACY] ?? 0) / total,
  };
}

export function formatMetrics(m: MetricsSummary): string {
  if (m.total === 0) return 'No requests counted yet.';
  const lines = ['Requests per day:'];
  for (const d of m.days) lines.push(`  ${d.day}  ${String(d.total).padStart(8)}`);
  lines.push('', 'Requests per app version (newest first):');
  for (const v of m.byVersion) {
    const share = ((v.requests / m.total) * 100).toFixed(1);
    lines.push(`  ${v.version.padEnd(10)} ${String(v.requests).padStart(8)}  ${share}%`);
  }
  lines.push('', `Builds without the header (legacy): ${(m.legacyShare * 100).toFixed(1)}%`);
  return lines.join('\n');
}
