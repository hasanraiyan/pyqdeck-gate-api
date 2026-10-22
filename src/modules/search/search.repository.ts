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

  /** How many published questions have a vector. Zero means the index is not built yet. */
  async indexedCount(): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(
      `select count(*)::int as n from question_embeddings e
       join questions q on q.id = e.question_id where q.status = 'published'`,
    );
    return rows[0]?.n ?? 0;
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

  async vectorOf(questionId: string): Promise<number[] | undefined> {
    const { rows } = await this.db.query<{ embedding: number[] }>(
      `select e.embedding from question_embeddings e
       join questions q on q.id = e.question_id
       where e.question_id = $1 and q.status = 'published'`,
      [questionId],
    );
    return rows[0]?.embedding;
  }

  /** Question ids most similar to `vector`, best first, with the total above the floor. */
  async rank(
    vector: number[],
    filter: QuestionFilter,
    floor: number,
    offset: number,
    limit: number,
  ): Promise<{ ids: string[]; total: number }> {
    const { where, params } = buildWhere(filter);
    const v = `$${params.length + 1}`;
    const f = `$${params.length + 2}`;
    const scored = `select q.id, vec_dot(qe.embedding, ${v}::float8[]) as score
      from questions q
      join editions e on e.id = q.edition_id
      join question_embeddings qe on qe.question_id = q.id ${where}`;
    const base = [...params, vector, floor];
    const total = await this.db.query<{ n: number }>(
      `select count(*)::int as n from (${scored}) s where s.score >= ${f}`,
      base,
    );
    const { rows } = await this.db.query<{ id: string }>(
      `select id from (${scored}) s where s.score >= ${f}
       order by s.score desc, s.id limit $${base.length + 1} offset $${base.length + 2}`,
      [...base, limit, offset],
    );
    return { ids: rows.map((r) => r.id), total: total.rows[0]?.n ?? 0 };
  }

  /** The questions nearest to a stored vector, never `excludeId` itself. */
  async nearest(vector: number[], excludeId: string, limit: number): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `select q.id from question_embeddings qe
       join questions q on q.id = qe.question_id
       where q.status = 'published' and q.id <> $2
       order by vec_dot(qe.embedding, $1::float8[]) desc, q.id limit $3`,
      [vector, excludeId, limit],
    );
    return rows.map((r) => r.id);
  }
}
