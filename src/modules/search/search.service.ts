import { AppError } from '@/common/errors/app-error';
import { ContentRepository, type QuestionFilter } from '@/modules/content/content.repository';
import { questionJson } from '@/modules/content/content.service';
import { makeCache, makeDedupe } from '@/modules/search/cache';
import { EmbeddingError, type Embedder } from '@/modules/search/embeddings';
import { SearchRepository } from '@/modules/search/search.repository';

const HOUR = 60 * 60 * 1000;

const unavailable = (message: string) => new AppError(503, message, 'SERVICE_UNAVAILABLE');

export class SearchService {
  // The same query twice costs one provider call; concurrent identical
  // queries share one call.
  private readonly vectors = makeCache<number[]>(HOUR, 300);
  private readonly dedupe = makeDedupe<number[]>();

  constructor(
    private readonly search: SearchRepository,
    private readonly content: ContentRepository,
    private readonly embedder: Embedder,
    private readonly floor: number,
  ) {}

  /** `query` is already trimmed and has single spaces. */
  async questions(query: string, filter: QuestionFilter, page: number, limit: number) {
    await this.requireIndex();
    const vector = await this.embed(query);
    const { ids, total } = await this.search.rank(
      vector,
      filter,
      this.floor,
      (page - 1) * limit,
      limit,
    );
    return {
      items: await this.load(ids),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async similar(questionId: string, limit: number) {
    if (!(await this.content.question(questionId))) throw AppError.notFound('Question not found');
    const vector = await this.search.vectorOf(questionId);
    if (!vector) throw unavailable('Search is being prepared. Try again in a little while.');
    return this.load(await this.search.nearest(vector, questionId, limit));
  }

  private async requireIndex() {
    if ((await this.search.indexedCount()) === 0) {
      throw unavailable('Search is being prepared. Try again in a little while.');
    }
  }

  private embed(query: string): Promise<number[]> {
    const key = query.toLowerCase();
    const cached = this.vectors.get(key);
    if (cached) return Promise.resolve(cached);
    return this.dedupe(key, async () => {
      try {
        const vector = await this.embedder.embedQuery(query);
        this.vectors.set(key, vector);
        return vector;
      } catch (err) {
        if (err instanceof EmbeddingError) {
          throw unavailable('Search is unavailable right now. Try again in a moment.');
        }
        throw err;
      }
    });
  }

  /** Full questions in the order of `ids`. Never carries an answer (FR-API-02). */
  private async load(ids: string[]) {
    const rows = await this.content.questionsByIds(ids);
    const topics = await this.content.topicsOf(ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [questionJson(row, topics.get(id) ?? [])] : [];
    });
  }
}
