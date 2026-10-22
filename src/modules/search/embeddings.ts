import { env } from '@/config/env';

/** The provider is unreachable, slow, or not configured. Search answers 503. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingError';
  }
}

/** What search and the sync command need from an embedding provider. */
export interface Embedder {
  readonly model: string;
  embedQuery(text: string): Promise<number[]>;
  embedDocuments(texts: string[]): Promise<number[][]>;
}

// The provider caps the `input` array at 32 strings per request.
const BATCH_SIZE = 32;
// A search must not hang; indexing a batch of 32 is allowed to take longer.
const QUERY_TIMEOUT_MS = 8000;
const BATCH_TIMEOUT_MS = 60_000;
const RETRIES = 2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function request(input: string | string[], timeoutMs: number): Promise<number[][]> {
  if (!env.EMBEDDING_API_KEY) throw new EmbeddingError('EMBEDDING_API_KEY is not set');
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(Math.min(1000 * 2 ** (attempt - 1), 5000));
    try {
      const res = await fetch(`${env.EMBEDDING_BASE_URL}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.EMBEDDING_API_KEY}`,
        },
        body: JSON.stringify({
          model: env.EMBEDDING_MODEL,
          input,
          dimensions: env.EMBEDDING_DIMENSIONS,
          encoding_format: 'float',
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`provider answered ${res.status}`);
      const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
      return body.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    } catch (err) {
      lastError = err;
      if (input instanceof Array) {
        console.error(
          `  attempt ${attempt + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  throw new EmbeddingError(
    `Embedding provider failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

export const providerEmbedder: Embedder = {
  model: env.EMBEDDING_MODEL,
  embedQuery: async (text) => {
    const [vector] = await request(text, QUERY_TIMEOUT_MS);
    if (!vector) throw new EmbeddingError('Embedding provider returned no vector');
    return vector;
  },
  async embedDocuments(texts) {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      if (i > 0) await sleep(500);
      out.push(...(await request(texts.slice(i, i + BATCH_SIZE), BATCH_TIMEOUT_MS)));
    }
    return out;
  },
};
