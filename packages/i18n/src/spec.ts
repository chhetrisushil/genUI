import { type MessageParameter, isPlainMessage, messageParameters } from "./format.js";
import { SOURCE_LOCALE } from "./negotiate.js";

// ── The Localization Specification ───────────────────────────────────────────
//
// PRD §13–14, §48.2. The contract between genUI and the people who translate it.
//
// The catalogue alone is a poor contract. `"Order": "Order"` tells a translator
// nothing about whether that is a purchase or a sort sequence — which are
// different words in German (Bestellung, Reihenfolge) — nor whether it is a
// column header with 12 characters of room or a page title with a line to spare.
// The Specification carries what the catalogue cannot: context, description,
// parameters, constraints, and where in the UI the string appears.
//
// Derived from the artifact, never hand-maintained (§14): the Blueprint owns the
// canonical message, the Specification is generated from it, and the locale
// resource is produced from the Specification. A translation team never edits a
// Blueprint.
//
// ── sourceHash, which the PRD does not have ──────────────────────────────────
//
// §34 versions the whole Specification, and §35 says a semantic change to a
// source message creates new translation work. Those two do not compose: with
// only a spec-level version you cannot tell WHICH keys went stale when one
// message changed, so a single copy edit either invalidates an entire locale or
// nothing at all. A per-key hash of the source message makes staleness exact —
// one key re-translates, the rest stay valid. This is what FormatJS and Lingui
// both do, and it is what makes §35's classification enforceable rather than
// advisory.

/** What kind of message this is, which decides how a translator must handle it. */
export type LocalizationEntryType = "text" | "plural" | "select" | "richText";

export interface LocalizationConstraints {
  /** Hard ceiling on rendered length — a column header, a button. */
  maxLength?: number;
  /** Lines available before the layout breaks. */
  maxLines?: number;
  /** Translations must keep this untranslated (a product name, a code). */
  doNotTranslate?: string[];
}

export interface LocalizationEntry {
  key: string;
  sourceMessage: string;
  type: LocalizationEntryType;
  /** Where this appears and what it is for. The thing a catalogue cannot say. */
  context: string;
  description?: string;
  parameters?: MessageParameter[];
  terminologyRef?: string;
  constraints?: LocalizationConstraints;
  /** A path a human can find: "Dashboard > Revenue KPI". */
  uiLocation?: string;
  screenshotRef?: string;
  /**
   * Hash of `sourceMessage`. A locale resource records the hash it was translated
   * against, so staleness is answerable per key rather than per release.
   */
  sourceHash: string;
}

export interface LocalizationSpec {
  version: string;
  namespace: string;
  sourceLocale: string;
  entries: LocalizationEntry[];
}

// ── Hashing ──────────────────────────────────────────────────────────────────

/**
 * FNV-1a, 64-bit, as 16 hex characters.
 *
 * Not a security hash and not trying to be — it answers "is this the same source
 * text I translated?", where the adversary is a copy edit rather than a person.
 * Chosen over SHA-256 because this module is isomorphic: the authoring client
 * generates specs in a browser with no node:crypto, and SubtleCrypto is async,
 * which would make every caller async for no benefit.
 *
 * 64 bits keeps birthday collisions negligible across a catalogue of any size a
 * product will have (~1 in 10^11 at 10,000 strings); 32 would not have (~1%).
 */
export function sourceHash(message: string): string {
  const PRIME = 1099511628211n;
  const MASK = 0xffffffffffffffffn;
  let hash = 14695981039346656037n;
  // Hash UTF-8 bytes, so the same text hashes the same everywhere regardless of
  // how a given runtime stores strings.
  const bytes = utf8Bytes(message);
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * PRIME) & MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

function utf8Bytes(value: string): number[] {
  const out: number[] = [];
  for (const char of value) {
    const cp = char.codePointAt(0) ?? 0;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
  }
  return out;
}

// ── Building an entry ────────────────────────────────────────────────────────

/** What kind of message this is, read from the message itself. */
export function entryTypeOf(message: string): LocalizationEntryType {
  if (isPlainMessage(message)) return /<[a-z][^>]*>/i.test(message) ? "richText" : "text";
  const params = messageParameters(message);
  if (params.some((p) => p.type === "plural" || p.type === "selectordinal")) return "plural";
  if (params.some((p) => p.type === "select")) return "select";
  return "text";
}

export interface EntryInput {
  key: string;
  sourceMessage: string;
  context: string;
  description?: string;
  terminologyRef?: string;
  constraints?: LocalizationConstraints;
  uiLocation?: string;
  screenshotRef?: string;
}

/** Build one specification entry, deriving everything derivable. */
export function localizationEntry(input: EntryInput): LocalizationEntry {
  const params = messageParameters(input.sourceMessage);
  return {
    key: input.key,
    sourceMessage: input.sourceMessage,
    type: entryTypeOf(input.sourceMessage),
    context: input.context,
    ...(input.description !== undefined && { description: input.description }),
    ...(params.length > 0 && { parameters: params }),
    ...(input.terminologyRef !== undefined && { terminologyRef: input.terminologyRef }),
    ...(input.constraints !== undefined && { constraints: input.constraints }),
    ...(input.uiLocation !== undefined && { uiLocation: input.uiLocation }),
    ...(input.screenshotRef !== undefined && { screenshotRef: input.screenshotRef }),
    sourceHash: sourceHash(input.sourceMessage),
  };
}

export function localizationSpec(
  namespace: string,
  entries: LocalizationEntry[],
  version = "1.0"
): LocalizationSpec {
  // ONE entry per key. Keys deliberately collapse casing variants — "Revenue by
  // region" and "Revenue by Region" are one translation task — so the same key
  // legitimately arrives more than once, and listing it twice would ask a
  // translator to do that task twice under a name that can only hold one answer.
  //
  // It also broke `--status`: with two source messages under one key, whichever
  // hash was stamped matched one of them and not the other, and a fully
  // translated locale reported strings as stale.
  //
  // First wins, which is the earliest by the caller's own traversal order — the
  // same tie-break the key registry used when it decided the two were one key.
  const byKey = new Map<string, LocalizationEntry>();
  for (const entry of entries) {
    if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
  }
  // Sorted by key so a spec regenerated from the same artifact is byte-identical
  // and its diff shows only real change.
  return {
    version,
    namespace,
    sourceLocale: SOURCE_LOCALE,
    entries: [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
}

// ── §35 change classification ────────────────────────────────────────────────

/**
 * How a source message changed, which decides whether translations survive it.
 *
 *   non-semantic  "Revenue Dashboard" → "Revenue dashboard"
 *                 Same words. Existing translations are probably still correct;
 *                 policy decides whether to re-review.
 *   semantic      "Revenue" → "Net Revenue"
 *                 Different meaning. Every translation is now wrong and must be
 *                 redone — silently keeping them would ship a mistranslation.
 */
export type MessageChange = "unchanged" | "non-semantic" | "semantic";

export function classifyChange(before: string, after: string): MessageChange {
  if (before === after) return "unchanged";
  return normalizeForComparison(before) === normalizeForComparison(after)
    ? "non-semantic"
    : "semantic";
}

/**
 * Reduce a message to the words it is made of.
 *
 * Case, punctuation and whitespace are presentation; changing them does not
 * change what a sentence MEANS, and treating "Revenue dashboard" as new work
 * would send a translation team a pile of no-op tasks and train them to skim.
 */
function normalizeForComparison(message: string): string {
  return message
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Diffing two specifications ───────────────────────────────────────────────

export interface SpecDiff {
  added: LocalizationEntry[];
  removed: LocalizationEntry[];
  /** Same key, changed source message — with the classification §35 asks for. */
  changed: { key: string; before: string; after: string; change: MessageChange }[];
}

export function diffSpecs(before: LocalizationSpec, after: LocalizationSpec): SpecDiff {
  const byKeyBefore = new Map(before.entries.map((e) => [e.key, e]));
  const byKeyAfter = new Map(after.entries.map((e) => [e.key, e]));

  const added = after.entries.filter((e) => !byKeyBefore.has(e.key));
  const removed = before.entries.filter((e) => !byKeyAfter.has(e.key));
  const changed: SpecDiff["changed"] = [];
  for (const entry of after.entries) {
    const previous = byKeyBefore.get(entry.key);
    if (previous === undefined) continue;
    if (previous.sourceHash === entry.sourceHash) continue;
    changed.push({
      key: entry.key,
      before: previous.sourceMessage,
      after: entry.sourceMessage,
      change: classifyChange(previous.sourceMessage, entry.sourceMessage),
    });
  }
  return { added, removed, changed };
}

// ── Staleness of a locale resource ───────────────────────────────────────────

/** A translated message, plus the source it was translated against (§34, §48.3). */
export interface LocaleResourceEntry {
  message: string;
  sourceHash?: string;
  /**
   * A machine suggestion nobody has reviewed yet.
   *
   * Treated as UNTRANSLATED everywhere it matters — coverage, staleness, and
   * the importer. A draft is a starting point for a translator, and the shape
   * of the data is what stops one reaching a reader: a file handed back
   * untouched installs nothing rather than installing machine output.
   */
  draft?: boolean;
}

export interface LocaleResource {
  namespace: string;
  locale: string;
  version: string;
  l10nSpecVersion?: string;
  messages: Record<string, string | LocaleResourceEntry>;
}

export interface ResourceStatus {
  /** Translated, and against the source text that is current. */
  current: string[];
  /** Translated, but against an older source message — needs re-translation. */
  stale: string[];
  /** In the spec with no translation at all. */
  missing: string[];
  /** Translated but no longer in the spec — safe to retire. */
  orphaned: string[];
  /** Translated with no recorded sourceHash, so staleness cannot be judged. */
  unverifiable: string[];
}

/**
 * Compare a locale resource against the specification it should satisfy.
 *
 * This is the answer §34 cannot give at spec-version granularity: exactly which
 * keys need work, rather than "resource 18 was built against spec 12".
 */
export function resourceStatus(spec: LocalizationSpec, resource: LocaleResource): ResourceStatus {
  const status: ResourceStatus = {
    current: [],
    stale: [],
    missing: [],
    orphaned: [],
    unverifiable: [],
  };
  const specKeys = new Set(spec.entries.map((e) => e.key));

  for (const entry of spec.entries) {
    const translation = resource.messages[entry.key];
    if (translation === undefined) {
      status.missing.push(entry.key);
      continue;
    }
    const text = typeof translation === "string" ? translation : translation.message;
    if (text === "" || (typeof translation !== "string" && translation.draft === true)) {
      status.missing.push(entry.key);
      continue;
    }
    const against = typeof translation === "string" ? undefined : translation.sourceHash;
    if (against === undefined) status.unverifiable.push(entry.key);
    else if (against === entry.sourceHash) status.current.push(entry.key);
    else status.stale.push(entry.key);
  }

  for (const key of Object.keys(resource.messages)) {
    if (!specKeys.has(key)) status.orphaned.push(key);
  }
  return status;
}
