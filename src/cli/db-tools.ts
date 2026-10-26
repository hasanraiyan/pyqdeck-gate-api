import type { Db } from '@/db/db';
import { loadContent } from '@/content/load';

export interface DbPingResult {
  ok: boolean;
  latencyMs: number;
  database: string;
  user: string;
  version: string;
  migrationsApplied: number;
  serverTime: string;
}

export interface DbDiffResult {
  papers: {
    contentOnly: string[];
    dbOnly: string[];
    inSync: string[];
  };
  editions: {
    contentOnly: string[];
    dbOnly: string[];
    details: {
      id: string;
      contentQuestions: number;
      dbDrafts: number;
      dbPublished: number;
      status: 'in_sync' | 'needs_publish' | 'count_mismatch' | 'not_in_db';
    }[];
  };
  embeddings: {
    publishedWithoutEmbeddings: number;
  };
}

export async function pingDb(db: Db): Promise<DbPingResult> {
  const start = performance.now();
  const res = await db.query<{
    version: string;
    now: string;
    current_database: string;
    current_user: string;
  }>('SELECT version(), NOW()::text as now, current_database(), current_user');
  const latencyMs = Math.round((performance.now() - start) * 10) / 10;

  const row = res.rows[0];
  let migrationsCount = 0;
  try {
    const migRes = await db.query<{ count: string }>(
      'SELECT count(*) as count FROM schema_migrations',
    );
    migrationsCount = Number(migRes.rows[0]?.count ?? 0);
  } catch {
    // schema_migrations might not exist if no migrations run yet
  }

  return {
    ok: true,
    latencyMs,
    database: row?.current_database ?? 'unknown',
    user: row?.current_user ?? 'unknown',
    version: row?.version?.split(' on ')[0] ?? 'PostgreSQL',
    migrationsApplied: migrationsCount,
    serverTime: row?.now ?? new Date().toISOString(),
  };
}

export async function diffDb(db: Db, root: string): Promise<DbDiffResult> {
  const content = await loadContent(root);

  // 1. Papers diff
  const contentPapers = new Set(content.papers.map((p) => p.code));
  const dbPapersRes = await db.query<{ code: string }>('SELECT code FROM papers');
  const dbPapers = new Set(dbPapersRes.rows.map((r) => r.code));

  const papersInSync = [...contentPapers].filter((p) => dbPapers.has(p));
  const papersContentOnly = [...contentPapers].filter((p) => !dbPapers.has(p));
  const papersDbOnly = [...dbPapers].filter((p) => !contentPapers.has(p));

  // 2. Editions diff
  const contentEditionsMap = new Map(content.editions.map((e) => [e.id, e]));
  const dbEditionsRes = await db.query<{ id: string }>('SELECT id FROM editions');
  const dbEditionsSet = new Set(dbEditionsRes.rows.map((r) => r.id));

  // Question counts in DB grouped by edition and status
  const qCountsRes = await db.query<{
    edition_id: string;
    status: string;
    count: string;
  }>(`
    SELECT edition_id, status, count(*) as count
    FROM questions
    GROUP BY edition_id, status
  `);

  const dbCounts = new Map<string, { draft: number; published: number }>();
  for (const row of qCountsRes.rows) {
    const curr = dbCounts.get(row.edition_id) ?? { draft: 0, published: 0 };
    if (row.status === 'published') curr.published = Number(row.count);
    else curr.draft += Number(row.count);
    dbCounts.set(row.edition_id, curr);
  }

  const editionDetails: DbDiffResult['editions']['details'] = [];
  const editionsContentOnly: string[] = [];

  for (const [id, ed] of contentEditionsMap) {
    const dbStat = dbCounts.get(id);
    const contentQCount = ed.questions.length;

    if (!dbEditionsSet.has(id)) {
      editionsContentOnly.push(id);
      editionDetails.push({
        id,
        contentQuestions: contentQCount,
        dbDrafts: 0,
        dbPublished: 0,
        status: 'not_in_db',
      });
    } else {
      const drafts = dbStat?.draft ?? 0;
      const published = dbStat?.published ?? 0;
      let status: 'in_sync' | 'needs_publish' | 'count_mismatch' = 'in_sync';

      if (published === contentQCount && drafts === 0) {
        status = 'in_sync';
      } else if (published + drafts === contentQCount && drafts > 0) {
        status = 'needs_publish';
      } else {
        status = 'count_mismatch';
      }

      editionDetails.push({
        id,
        contentQuestions: contentQCount,
        dbDrafts: drafts,
        dbPublished: published,
        status,
      });
    }
  }

  const editionsDbOnly = [...dbEditionsSet].filter((id) => !contentEditionsMap.has(id));

  // 3. Search embeddings sync check
  let publishedWithoutEmbeddings = 0;
  try {
    const embRes = await db.query<{ count: string }>(`
      SELECT count(*) as count
      FROM questions q
      LEFT JOIN question_embeddings qe ON q.id = qe.question_id
      WHERE q.status = 'published' AND qe.question_id IS NULL
    `);
    publishedWithoutEmbeddings = Number(embRes.rows[0]?.count ?? 0);
  } catch {
    // question_embeddings table may not exist if search migration hasn't run
  }

  return {
    papers: {
      contentOnly: papersContentOnly,
      dbOnly: papersDbOnly,
      inSync: papersInSync,
    },
    editions: {
      contentOnly: editionsContentOnly,
      dbOnly: editionsDbOnly,
      details: editionDetails,
    },
    embeddings: {
      publishedWithoutEmbeddings,
    },
  };
}
