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
export async function syncEmbeddings(db: Db, embedder: Embedder): Promise<SyncSummary> {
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

  const vectors = await embedder.embedDocuments(todo.map((t) => t.text));
  await repo.upsert(todo.map((t, i) => ({ ...t, embedding: vectors[i]!, model: embedder.model })));
  const dropped = await repo.dropGone();
  return { added, refreshed, dropped, total: questions.length };
}
