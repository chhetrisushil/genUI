// ── LexoRank fractional indexing (the unsalted client mint) ──────────────────
// Keys are strings over a monotonic base-62 alphabet (ASCII '0'<…'9'<'A'<…'Z'<'a'<…'z'
// is order-preserving over this subset), so plain lexicographic string compare on
// stored keys yields the right sibling order. `orderKeyBetween(a, b)` returns a key
// STRICTLY between a and b; null bounds mean -∞ (prepend) / +∞ (append).
//
// This is the browser-safe mint the authoring app uses to author an insert / move (loom-ui's own
// `orderKeyBetween` lives behind its main entry, whose dist reaches `node:crypto`). The server
// salts the key it receives (`saltClientOrder`), so concurrent authors do not collide.

const BASE = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const RADIX = BASE.length; // 62

export function orderKeyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new Error(`orderKeyBetween: lower bound "${a}" is not < upper bound "${b}"`);
  }
  let result = "";
  for (let i = 0; ; i++) {
    // Digit of each bound at position i: lower defaults to 0 (prefix is a valid
    // lower bound), upper defaults to RADIX (any digit keeps us below the prefix).
    const lo = a !== null && i < a.length ? BASE.indexOf(a[i]) : 0;
    const hi = b !== null && i < b.length ? BASE.indexOf(b[i]) : RADIX;
    if (lo + 1 < hi) {
      // Room for a digit strictly between the bounds — done in one more char.
      result += BASE[Math.floor((lo + hi) / 2)];
      return result;
    }
    // Bounds are adjacent/equal at this position: keep the lower digit and descend.
    result += BASE[lo];
  }
}

/** The order key that sorts strictly after every key in `siblings` (append). */
export function orderKeyAfterAll(siblings: { order: string }[]): string {
  const max = siblings.reduce<string | null>(
    (m, s) => (m === null || s.order > m ? s.order : m),
    null
  );
  return orderKeyBetween(max, null);
}
