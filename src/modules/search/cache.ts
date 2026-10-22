/** Bounded LRU + TTL cache. The cap keeps it from leaking memory. */
export function makeCache<T>(ttlMs: number, max = 500) {
  const store = new Map<string, { value: T; time: number }>();
  return {
    get(key: string): T | undefined {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() - entry.time > ttlMs) {
        store.delete(key);
        return undefined;
      }
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T) {
      if (store.has(key)) store.delete(key);
      else if (store.size >= max) store.delete(store.keys().next().value as string);
      store.set(key, { value, time: Date.now() });
    },
    clear() {
      store.clear();
    },
  };
}

/** Concurrent calls with the same key share one run of `fn`; the entry is dropped when it settles. */
export function makeDedupe<T>() {
  const inflight = new Map<string, Promise<T>>();
  return (key: string, fn: () => Promise<T>): Promise<T> => {
    const running = inflight.get(key);
    if (running) return running;
    const promise = fn().finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  };
}

/**
 * Memoizes an async read for `ttlMs`, and lets concurrent calls with the same key share one run.
 * Failures are never kept, so a 404 is looked up again. A `ttlMs` of 0 turns it off.
 */
export function makeCached(ttlMs: number, max = 500) {
  if (ttlMs <= 0) return <T>(_key: string, fn: () => Promise<T>) => fn();
  const cache = makeCache<unknown>(ttlMs, max);
  const dedupe = makeDedupe<unknown>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit !== undefined) return Promise.resolve(hit as T);
    return dedupe(key, async () => {
      const value = await fn();
      cache.set(key, value);
      return value;
    }) as Promise<T>;
  };
}
