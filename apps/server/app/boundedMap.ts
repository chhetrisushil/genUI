/**
 * A Map with a ceiling, evicting least-recently-written first.
 *
 * The problem it solves is the one loom found in its own long-lived consumers
 * (`AgentSurfaceRuntime`, `InProcessA2ABus`): state keyed by execution id, in a process
 * that runs for weeks, with a `delete` on the happy path only. Every abandoned
 * interaction — a browser tab closed mid-wizard, an execution that never settles — leaves
 * an entry nothing will ever remove. It is not a fast leak, which is exactly why it
 * survives review: it looks correct, and the delete really is there.
 *
 * Eviction is by insertion order (a JS Map iterates in insertion order, and `set` on an
 * existing key does NOT reorder — so `retain` deletes first to make writes recency
 * ordering). Losing the oldest entry is safe for every caller here: each holds
 * *interactive* state whose durable counterpart lives in Postgres, so an eviction
 * degrades to the same answer an unknown id already gets.
 *
 * Deliberately not a TTL: a timer per entry, or a sweep, is more machinery than the
 * problem needs, and a cap is the property we actually want to assert — memory is bounded
 * no matter what traffic does.
 */
export class BoundedMap<K, V> {
  private readonly entries = new Map<K, V>();

  constructor(private readonly max: number) {
    if (max < 1) throw new Error("BoundedMap: max must be >= 1");
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: K): V | undefined {
    return this.entries.get(key);
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  /** Iterate the values, oldest write first. */
  values(): IterableIterator<V> {
    return this.entries.values();
  }

  clear(): void {
    this.entries.clear();
  }

  /** Insert or update, then evict oldest-first back down to the cap. */
  set(key: K, value: V): void {
    this.entries.delete(key); // re-insert so write order IS recency order
    this.entries.set(key, value);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }
}
