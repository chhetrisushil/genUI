// ── Dotted-path reads over a raw tool output (re-homed from compose/manifest.ts, 6.3 D1c) ────

/**
 * Read a dotted path (with optional [i] indices) out of a raw output.
 *
 * OWN PROPERTIES ONLY. The path is written by the MODEL (inside a
 * `{{nodes.…}}` template) and walked over a tool response, so an unguarded
 * lookup lets a generated plan reach `constructor`, `__proto__` or `toString`
 * and pull a function or a shared prototype out of what is supposed to be data.
 * Nothing downstream would report it either: a function silently disappears at
 * `JSON.stringify`, leaving the tool invoked without an argument it required.
 * Legitimate data is JSON, and JSON has only own properties, so this costs
 * nothing real.
 */
export function resolvePath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    const m = /^([^[\]]+)((\[\d+\])*)$/.exec(part);
    if (!m || cur === null || typeof cur !== "object") return undefined;
    if (!Object.hasOwn(cur, m[1])) return undefined;
    cur = (cur as Record<string, unknown>)[m[1]];
    const indices = m[2].match(/\d+/g);
    if (indices) {
      for (const idx of indices) {
        if (!Array.isArray(cur)) return undefined;
        cur = cur[Number(idx)];
      }
    }
  }
  return cur;
}
