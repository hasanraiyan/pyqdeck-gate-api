import type { Db } from '@/db/db';
import type { Embedder } from '@/modules/search/embeddings';
import { renderQuestionText } from '@/modules/search/renderQuestionText';
import { SearchRepository } from '@/modules/search/search.repository';

export interface SyncSummary {
  /** Questions that had no vector. */
  added: number;
  /** Questions whose text or model changed since the vector was made. */
  refreshed: number;
  /** Vectors of questions that are deleted or unpublished. */
  dropped: number;
  total: number;
}

/**
 * Brings the index in step with the published questions: index what is
 * missing, refresh what is stale, drop what is gone. Idempotent, so the
 * second run changes nothing.
 */
export async function syncEmbeddings(
  db: Db,
  embedder: Embedder,
  onProgress: (message: string) => void = () => {},
): Promise<SyncSummary> {
  const repo = new SearchRepository(db);
  const have = new Map((await repo.indexed()).map((r) => [r.questionId, r]));
  const questions = await repo.publishedContent();

  let added = 0;
  let refreshed = 0;
  const todo: { questionId: string; text: string }[] = [];
  for (const q of questions) {
    const text = renderQuestionText(q.content);
    if (!text) continue;
    const row = have.get(q.id);
    if (!row) added++;
    else if (row.text !== text || row.model !== embedder.model) refreshed++;
    else continue;
    todo.push({ questionId: q.id, text });
  }

  // One batch at a time, saved as it finishes: progress is visible in the
  // database, and a failed run resumes where it stopped.
  const BATCH = 32;
  onProgress(
    `${questions.length} published questions, ${todo.length} to embed (${added} new, ${refreshed} stale)`,
  );
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const vectors = await embedder.embedDocuments(batch.map((t) => t.text));
    await repo.upsert(
      batch.map((t, j) => ({ ...t, embedding: vectors[j]!, model: embedder.model })),
    );
    onProgress(`embedded ${Math.min(i + BATCH, todo.length)}/${todo.length}`);
  }
  const dropped = await repo.dropGone();
  return { added, refreshed, dropped, total: questions.length };
}
