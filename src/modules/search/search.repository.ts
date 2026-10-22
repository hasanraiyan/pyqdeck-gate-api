import type { Db } from '@/db/db';
import { buildWhere, type QuestionFilter } from '@/modules/content/content.repository';

export interface IndexedRow {
  questionId: string;
  text: string;
  model: string;
}

/** SQL of the search index. Only published questions are ever returned. */
export class SearchRepository {
  constructor(private readonly db: Db) {}

  /**
   * A cheap fingerprint of the index: it changes whenever a vector is added, refreshed or
   * dropped. Only published questions count, so zero means the index is not built yet.
   */
  async stamp(): Promise<{ count: number; latest: string }> {
    const { rows } = await this.db.query<{ n: number; latest: string | null }>(
      `select count(*)::int as n, max(e.synced_at)::text as latest
       from question_embeddings e
       join questions q on q.id = e.question_id where q.status = 'published'`,
    );
    return { count: rows[0]?.n ?? 0, latest: rows[0]?.latest ?? '' };
  }

  /** Every vector. Small enough to hold in memory (a few hundred questions). */
  async vectors(): Promise<Map<string, number[]>> {
    const { rows } = await this.db.query<{ questionId: string; embedding: number[] }>(
      `select question_id as "questionId", embedding from question_embeddings`,
    );
    return new Map(rows.map((r) => [r.questionId, r.embedding]));
  }

  /** Ids of the published questions that match the filter. No ranking: that happens in memory. */
  async candidates(filter: QuestionFilter): Promise<string[]> {
    const { where, params } = buildWhere(filter);
    const { rows } = await this.db.query<{ id: string }>(
      `select q.id from questions q join editions e on e.id = q.edition_id ${where}`,
      params,
    );
    return rows.map((r) => r.id);
  }

  async publishedContent(): Promise<{ id: string; content: unknown }[]> {
    const { rows } = await this.db.query<{ id: string; content: unknown }>(
      `select id, content from questions where status = 'published' order by id`,
    );
    return rows;
  }

  async indexed(): Promise<IndexedRow[]> {
    const { rows } = await this.db.query<IndexedRow>(
      `select question_id as "questionId", text, model from question_embeddings`,
    );
    return rows;
  }

  async upsert(rows: { questionId: string; text: string; embedding: number[]; model: string }[]) {
    if (rows.length === 0) return;
    await this.db.transaction(async (tx) => {
      for (const r of rows) {
        await tx.query(
          `insert into question_embeddings (question_id, text, embedding, model, synced_at)
           values ($1, $2, $3::float8[], $4, now())
           on conflict (question_id) do update set text = excluded.text,
             embedding = excluded.embedding, model = excluded.model, synced_at = now()`,
          [r.questionId, r.text, r.embedding, r.model],
        );
      }
    });
  }

  /** Removes vectors of questions that are deleted or no longer published. */
  async dropGone(): Promise<number> {
    const { rows } = await this.db.query<{ question_id: string }>(
      `delete from question_embeddings
       where question_id not in (select id from questions where status = 'published')
       returning question_id`,
    );
    return rows.length;
  }
}
