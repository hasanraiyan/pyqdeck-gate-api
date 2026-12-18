import Fuse from 'fuse.js';
import { AppError } from '@/common/errors/app-error';
import { ContentRepository, type QuestionFilter } from '@/modules/content/content.repository';
import { questionJson } from '@/modules/content/content.service';
import { makeCache, makeDedupe } from '@/modules/search/cache';
import { EmbeddingError, type Embedder } from '@/modules/search/embeddings';
import { renderQuestionText } from '@/modules/search/renderQuestionText';
import { SearchRepository } from '@/modules/search/search.repository';

const HOUR = 60 * 60 * 1000;

const unavailable = (message: string, retryAfterSeconds = 5) =>
  new AppError(503, message, 'SERVICE_UNAVAILABLE', undefined, {
    'Retry-After': String(retryAfterSeconds),
  });

// Float32 halves the memory of the index; the sum is still kept in double precision.
const dot = (a: Float32Array, b: Float32Array) => {
  let sum = 0;
  for (let i = 0, n = Math.min(a.length, b.length); i < n; i++) sum += a[i]! * b[i]!;
  return sum;
};

type Index = Map<string, Float32Array>;

export class SearchService {
  // The same query twice costs one provider call; concurrent identical
  // queries share one call.
  private readonly vectors = makeCache<number[]>(HOUR, 300);
  private readonly dedupe = makeDedupe<number[]>();
  // All question vectors, kept in memory (a few hundred) and reloaded only when the
  // index changes. Ranking them here replaces a per-row SQL function over every question.
  private index?: { stamp: string; vectors: Index };
  private readonly loadIndex = makeDedupe<Index>();

  constructor(
    private readonly search: SearchRepository,
    private readonly content: ContentRepository,
    private readonly embedder: Embedder,
    private readonly floor: number,
    private readonly repeatFloor: number = 0.9,
    private repeatsEnabled: boolean = true,
  ) {}

  setRepeatsEnabled(enabled: boolean) {
    this.repeatsEnabled = enabled;
  }

  isRepeatsEnabled(): boolean {
    return this.repeatsEnabled;
  }

  /** `query` is already trimmed and has single spaces. */
  async questions(
    query: string,
    filter: QuestionFilter,
    page: number,
    limit: number,
    mode: 'semantic' | 'fuzzy' = 'fuzzy',
    options: { includeDifficulty?: boolean } = {},
  ) {
    const includeDifficulty = options.includeDifficulty ?? false;
    if (mode === 'fuzzy') return this.fuzzyQuestions(query, filter, page, limit, includeDifficulty);

    const ready = this.currentIndex();
    // An index that was built is almost always still there, so its check runs alongside the
    // embedding. An unbuilt one must answer 503 first: the provider call is not free.
    if (!this.index) await ready;
    const [index, candidates, vector] = await Promise.all([
      ready,
      this.search.candidates(filter),
      this.embed(query),
    ]);
    const q = Float32Array.from(vector);
    const scored: { id: string; score: number }[] = [];
    for (const id of candidates) {
      const v = index.get(id);
      if (!v) continue;
      const score = dot(v, q);
      if (score >= this.floor) scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const total = scored.length;
    const ids = scored.slice((page - 1) * limit, page * limit).map((s) => s.id);
    return {
      items: await this.load(ids, includeDifficulty),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  /** Fuzzy text search over published question wording; it does not need the vector index. */
  private async fuzzyQuestions(
    query: string,
    filter: QuestionFilter,
    page: number,
    limit: number,
    includeDifficulty = false,
  ) {
    const candidateIds = await this.search.candidates(filter);
    const rows = await this.content.questionsByIds(candidateIds);
    const fuse = new Fuse(
      rows.map((row) => ({
        id: row.id,
        text: renderQuestionText(row.content),
        topics: row.topics,
      })),
      {
        keys: [
          { name: 'text', weight: 0.75 },
          { name: 'topics.name', weight: 0.18 },
          { name: 'topics.subject', weight: 0.07 },
        ],
        includeScore: true,
        threshold: 0.4,
        ignoreLocation: true,
      },
    );
    const matches = fuse.search(query).sort((a, b) => a.score! - b.score!);
    const total = matches.length;
    const ids = matches.slice((page - 1) * limit, page * limit).map((match) => match.item.id);
    return {
      items: await this.load(ids, includeDifficulty),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async similar(questionId: string, limit: number) {
    const index = this.currentIndex();
    index.catch(() => {}); // surfaced below, after the 404 check
    const published = await this.search.candidates({});
    if (!published.includes(questionId)) throw AppError.notFound('Question not found');
    const vectors = await index;
    const own = vectors.get(questionId);
    if (!own) throw unavailable('Search is being prepared. Try again in a little while.', 30);
    const ids = published
      .filter((id) => id !== questionId && vectors.has(id))
      .map((id) => ({ id, score: dot(vectors.get(id)!, own) }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map((s) => s.id);
    return this.load(ids);
  }

  /**
   * Questions that repeat this one in other exam years.
   * Scoped to the same paper by default (unless disabled or paper overridden),
   * gated by a high similarity floor (e.g. 0.9), and strictly excludes questions from the same year.
   * If repeats are disabled, returns an empty array.
   */
  async repeats(
    questionId: string,
    limit: number,
    options?: { samePaper?: boolean; paper?: string },
  ) {
    if (!this.repeatsEnabled) return [];

    const index = this.currentIndex();
    index.catch(() => {}); // surfaced below, after the 404 check
    const source = await this.content.question(questionId);
    if (!source) throw AppError.notFound('Question not found');

    const filter: QuestionFilter = options?.paper
      ? { papers: [options.paper] }
      : (options?.samePaper ?? true)
        ? { papers: [source.paperCode] }
        : {};

    const published = await this.search.candidates(filter);
    const vectors = await index;
    const own = vectors.get(questionId);
    if (!own) throw unavailable('Search is being prepared. Try again in a little while.', 30);

    const matches: { id: string; score: number }[] = [];
    for (const id of published) {
      if (id === questionId) continue;
      const v = vectors.get(id);
      if (!v) continue;
      const score = dot(v, own);
      if (score >= this.repeatFloor) matches.push({ id, score });
    }

    if (matches.length === 0) return [];

    matches.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

    const rows = await this.content.questionsByIds(matches.map((m) => m.id));
    const rowsById = new Map(rows.map((r) => [r.id, r]));

    const candidateIds = matches
      .filter((m) => {
        const row = rowsById.get(m.id);
        return row && row.year !== source.year;
      })
      .slice(0, limit)
      .map((m) => m.id);

    return this.load(candidateIds);
  }

  /** The vectors in memory, reloaded when the index fingerprint changed (a sync ran). */
  private async currentIndex(): Promise<Index> {
    const { count, latest } = await this.search.stamp();
    if (count === 0)
      throw unavailable('Search is being prepared. Try again in a little while.', 30);
    const stamp = `${count}:${latest}`;
    if (this.index?.stamp === stamp) return this.index.vectors;
    return this.loadIndex(stamp, async () => {
      const vectors: Index = new Map();
      for (const [id, v] of await this.search.vectors()) vectors.set(id, Float32Array.from(v));
      this.index = { stamp, vectors };
      return vectors;
    });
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
  private async load(ids: string[], includeDifficulty = false) {
    const byId = new Map((await this.content.questionsByIds(ids)).map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [questionJson(row, includeDifficulty)] : [];
    });
  }
}
