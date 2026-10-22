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
