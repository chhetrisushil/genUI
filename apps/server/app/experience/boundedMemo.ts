/**
 * Memoize an async lookup by key in a bounded LRU (insertion order of a Map, refreshed on a hit).
 * The RESOLVED value is cached whatever it is — `undefined` (a refusal) included, so a refused
 * key does not redo its work. In-flight calls for one key share a promise; a rejection is never
 * cached (the next call retries). Keys must name immutable inputs.
 */
export function memoizeLru<K, V>(
  load: (key: K) => Promise<V>,
  max: number
): { (key: K): Promise<V>; size(): number } {
  const cache = new Map<K, Promise<V>>();
  const get = (key: K): Promise<V> => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit); // most recently used last
      return hit;
    }
    const p = load(key);
    cache.set(key, p);
    p.catch(() => {
      if (cache.get(key) === p) cache.delete(key);
    });
    if (cache.size > max) cache.delete(cache.keys().next().value as K);
    return p;
  };
  return Object.assign(get, { size: () => cache.size });
}
