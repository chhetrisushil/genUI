// ── Minting a stable key for a message ───────────────────────────────────────
//
// PRD §11 requires keys that are "stable, semantic, deterministic, and
// independent of source-language wording", and §39–40 implement that by telling
// the MODEL to generate them. That is an instruction, not a mechanism. Nothing
// makes a model asked twice for a revenue dashboard emit `dashboard.revenue`
// both times rather than `revenue.total` or `kpi.revenue` — and a key that
// changes orphans every translation of it, which is the exact failure §11 exists
// to prevent, now triggered by REGENERATION instead of by a copy edit.
//
// So keys are minted here, deterministically, rather than asked for.
//
// ── What "independent of wording" actually means ─────────────────────────────
//
// A key is DERIVED from the English at first sight and then FROZEN. Independence
// from wording is a property of its lifetime, not of its origin: once minted,
// later edits to the message do not move it (that is what the registry below is
// for). Deriving it from the words is what makes it readable and what makes it
// reproducible without shared state.
//
// Normalization is where the value is. Case and punctuation are presentation, so
// "Revenue by Region" and "Revenue by region" mint the SAME key. That is not
// hypothetical: the first spec generated from the real dashboard estate had five
// such pairs, each one a translation commissioned twice, from two people, with no
// guarantee the two answers agree.
//
// ── The limit, stated plainly ────────────────────────────────────────────────
//
// Identical English collapses to one key even when it means two things — "Order"
// as a purchase and "Order" as a sort sequence are Bestellung and Reihenfolge in
// German. No automatic scheme can tell those apart. This is no WORSE than keying
// by English text (which is what ships today), and the Specification's `context`
// is how a translator sees the ambiguity and can ask for the key to be split.
// Splitting it is a human decision, and `KeyRegistry` accepts one.

/** Longest key a mint will produce, before the disambiguating suffix. */
const MAX_KEY_LENGTH = 60;

/**
 * The comparable core of a message: its words, in order, with nothing else.
 *
 * Two messages with the same normalization are the same translation task. This
 * is deliberately the same rule `classifyChange` uses to call an edit
 * "non-semantic" — one definition of "these are the same words", used by both.
 */
export function normalizeKeySource(message: string): string {
  return (
    message
      .toLowerCase()
      .normalize("NFKD")
      // Strip combining marks, so "café" and "cafe" are one key rather than two.
      .replace(/\p{M}+/gu, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
  );
}

/** A namespace for a key, so a widget title and a filter label do not collide. */
export type KeyScope = "dashboard" | "widget" | "view" | "field" | "filter" | "note" | "data";

/**
 * Derive a key from a message and where it sits.
 *
 * Scoped so that the same words in genuinely different roles stay separable —
 * a filter labelled "Region" and a column named "Region" are the same word doing
 * different jobs, and a translator may want different lengths for them.
 */
export function mintKey(message: string, scope: KeyScope = "dashboard"): string {
  const words = normalizeKeySource(message).split(" ").filter(Boolean);
  if (words.length === 0) return `${scope}.untitled`;
  let slug = words.join("_");
  if (slug.length > MAX_KEY_LENGTH) {
    // Trim on a word boundary so the key stays readable rather than truncated
    // mid-word; a hash of the full text keeps two long messages distinct.
    const kept: string[] = [];
    let length = 0;
    for (const word of words) {
      if (length + word.length + 1 > MAX_KEY_LENGTH) break;
      kept.push(word);
      length += word.length + 1;
    }
    slug = `${kept.join("_") || words[0].slice(0, MAX_KEY_LENGTH)}_${shortHash(message)}`;
  }
  return `${scope}.${slug}`;
}

/** 6 hex chars — enough to separate long messages that share a prefix. */
function shortHash(message: string): string {
  let hash = 2166136261;
  for (let i = 0; i < message.length; i++) {
    hash ^= message.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

/** Which scope a location string implies. */
export function scopeFor(where: string | undefined): KeyScope {
  if (where === undefined) return "data";
  if (where === "Dashboard > title") return "dashboard";
  if (where.startsWith("View ")) return "view";
  if (where.includes("filters")) return "filter";
  if (where.includes("field label") || where.includes("placeholder") || where.includes("submit"))
    return "field";
  if (where.endsWith("> text")) return "note";
  if (where.endsWith("> title")) return "widget";
  return "data";
}

// ── Reconciliation ───────────────────────────────────────────────────────────

export interface KeyRecord {
  key: string;
  sourceMessage: string;
  scope?: KeyScope;
}

/**
 * The keys already in use, so a regenerated artifact keeps them.
 *
 * Minting alone handles the common case, because it is deterministic: the same
 * words always produce the same key with no shared state at all. The registry
 * handles the two cases minting cannot.
 *
 *   A message was REWORDED. §35 calls that new translation work, but the key
 *   must not move — otherwise the translations of the old wording are orphaned
 *   rather than marked stale, and the difference between those two is whether a
 *   team can see what happened.
 *
 *   A human assigned a better key. "Order" meaning two things needs two keys,
 *   and only a person can say so. An explicit record always wins over a mint.
 */
export class KeyRegistry {
  private readonly byKey = new Map<string, KeyRecord>();
  private readonly byNormalized = new Map<string, KeyRecord>();

  constructor(records: readonly KeyRecord[] = []) {
    for (const record of records) this.add(record);
  }

  private add(record: KeyRecord): void {
    this.byKey.set(record.key, record);
    const id = `${record.scope ?? ""}|${normalizeKeySource(record.sourceMessage)}`;
    // First writer wins: an earlier record is the established key, and quietly
    // repointing an existing message at a newer one is how translations get lost.
    if (!this.byNormalized.has(id)) this.byNormalized.set(id, record);
  }

  /** The key for this message — reusing an established one wherever possible. */
  resolve(message: string, scope: KeyScope = "dashboard"): string {
    const established = this.byNormalized.get(`${scope}|${normalizeKeySource(message)}`);
    if (established !== undefined) return established.key;

    const minted = mintKey(message, scope);
    const clash = this.byKey.get(minted);
    if (
      clash !== undefined &&
      normalizeKeySource(clash.sourceMessage) !== normalizeKeySource(message)
    ) {
      // Two different messages that normalize to the same slug — only possible
      // for long messages sharing a trimmed prefix. Disambiguate rather than let
      // one silently inherit the other's translation.
      const unique = `${minted}_${shortHash(message)}`;
      this.add({ key: unique, sourceMessage: message, scope });
      return unique;
    }
    this.add({ key: minted, sourceMessage: message, scope });
    return minted;
  }

  /**
   * Record that a key's message changed, keeping the key.
   *
   * This is §35's "same key, new translation work" — the reason a rewording is
   * recoverable at all.
   */
  rename(key: string, newMessage: string): boolean {
    const record = this.byKey.get(key);
    if (record === undefined) return false;
    const oldId = `${record.scope ?? ""}|${normalizeKeySource(record.sourceMessage)}`;
    this.byNormalized.delete(oldId);
    this.add({ ...record, sourceMessage: newMessage });
    return true;
  }

  records(): KeyRecord[] {
    return [...this.byKey.values()];
  }

  get size(): number {
    return this.byKey.size;
  }
}
