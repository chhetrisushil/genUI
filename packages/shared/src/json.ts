/**
 * Order-insensitive JSON serialization: recursively sorts object keys so two
 * structurally-equal values stringify identically regardless of key order.
 *
 * Needed because a layout that round-trips through Postgres `jsonb` comes back
 * with reordered keys (e.g. `timeRange` before `components`), so a plain
 * `JSON.stringify(a) === JSON.stringify(b)` comparison of "is the reloaded head
 * the same as what I already have?" spuriously reports a difference and triggers
 * a needless full re-hydrate. Comparing `stableStringify` values fixes that.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

/** Structural equality via order-insensitive serialization. */
export function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}
