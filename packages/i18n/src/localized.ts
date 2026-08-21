// ── A message the Blueprint carries, and how it resolves ─────────────────────
//
// PRD §5.1, §9–12, §16–18. A user-visible string in a Blueprint is either a bare
// string (everything written before this existed) or:
//
//   { kind: "localized", key: "dashboard.revenue", defaultMessage: "Revenue" }
//
// The two fields do different jobs and BOTH are required (§5.3):
//
//   key             names the message, so a translation survives a copy edit
//   defaultMessage  is the canonical source text, AND the last-resort rendering
//
// The second is the load-bearing half. Because the Blueprint always carries its
// own English, it is renderable with no locale resource at all (§5.1, Invariant 3)
// — translations can arrive days after a dashboard ships, an outage in whatever
// serves them costs language quality and nothing else (§18), and a reader NEVER
// sees a raw key on screen (Invariant 4).
//
// ── Why bare strings still work ──────────────────────────────────────────────
// A bare string is treated as a message whose key IS its English text — which is
// exactly how the existing catalogue is keyed. So the two forms resolve through
// ONE catalogue and one lookup, stored artifacts keep rendering untouched (and
// keep their content-addressed versionHash), and keys can be introduced where they
// earn their keep rather than in a flag-day migration.

import { type FormatParams, formatMessage } from "./format.js";
import type { Catalog, I18nIssue } from "./i18n.js";
import { fallbackChain } from "./negotiate.js";

/** A parameter's value: either a literal, or a reference into hydrated data. */
export type LocalizedParam = { binding: string } | { value: string | number | boolean };

/** A user-visible message carried by the Blueprint (PRD §10, §48.1). */
export interface LocalizedValue {
  kind: "localized";
  /** Stable semantic identifier — never the source-language wording (§11). */
  key: string;
  /** Canonical source-language text. Required, non-empty, never the key (§12). */
  defaultMessage: string;
  params?: Record<string, LocalizedParam>;
}

/** Anywhere a Blueprint may hold user-visible text. */
export type MessageLike = string | LocalizedValue;

export function isLocalizedValue(value: unknown): value is LocalizedValue {
  if (value === null || typeof value !== "object") return false;
  const v = value as Partial<LocalizedValue>;
  return (
    v.kind === "localized" && typeof v.key === "string" && typeof v.defaultMessage === "string"
  );
}

/**
 * The source-language text, whichever form the message is in.
 *
 * This is what gets extracted for translators and what a reader sees when nothing
 * else resolves, so it is the one function that must never return a key.
 */
export function messageOf(value: MessageLike): string {
  return isLocalizedValue(value) ? value.defaultMessage : value;
}

/**
 * What to look the message up BY.
 *
 * A structured message uses its key. A bare string uses its own text, which is how
 * today's catalogue is keyed — so both forms share one catalogue.
 */
export function lookupKeyOf(value: MessageLike): string {
  return isLocalizedValue(value) ? value.key : value;
}

/** The key, only where one genuinely exists. */
export function keyOf(value: MessageLike): string | undefined {
  return isLocalizedValue(value) ? value.key : undefined;
}

/** Replace the text of a message, keeping its key and params. */
export function withMessage(value: MessageLike, text: string): MessageLike {
  return isLocalizedValue(value) ? { ...value, defaultMessage: text } : text;
}

// ── Resolution ───────────────────────────────────────────────────────────────

/** Why a message did not render in the locale that was asked for (PRD §19). */
export type FallbackReason =
  /** The requested locale had no catalogue at all. */
  | "resource-missing"
  /** There was a catalogue, but no entry for this key. */
  | "key-missing"
  /** The entry existed but was blank — a string nobody has got to yet. */
  | "key-empty"
  /** The entry was there but could not be formatted (bad ICU, missing param). */
  | "invalid-message";

export interface Resolution {
  /** What to render. Never a key, never blank when a defaultMessage exists. */
  text: string;
  /** The locale the text actually came from; `undefined` when it is the default. */
  from?: string;
  /** Absent when the requested locale resolved cleanly. */
  fallback?: FallbackReason;
}

/** Catalogues by locale — whatever the caller has loaded. */
export type CatalogLookup = (locale: string) => Catalog | undefined;

export interface ResolveOptions {
  /** Values for the message's placeholders. */
  params?: FormatParams;
  /** Application default locale to try before giving up (PRD §17). */
  defaultLocale?: string;
  /** Reported rather than thrown, so a bad message cannot break a render. */
  onIssue?: (issue: I18nIssue) => void;
}

/**
 * Resolve a message for a locale, per PRD §16.
 *
 *   1. the requested locale
 *   2. its fallback chain — de-CH → de
 *   3. the application default locale
 *   4. the Blueprint's own defaultMessage
 *
 * Step 4 cannot fail, which is the point: every path ends in something a person
 * can read. The reason for landing there is reported so the gap is visible in
 * telemetry (§45 — end users see language, operators see the failure).
 */
export function resolveLocalized(
  value: MessageLike,
  locale: string,
  catalogs: CatalogLookup,
  opts: ResolveOptions = {}
): Resolution {
  const fallbackText = messageOf(value);
  const key = lookupKeyOf(value);
  const chain = [...fallbackChain(locale)];
  if (opts.defaultLocale !== undefined && !chain.includes(opts.defaultLocale)) {
    chain.push(opts.defaultLocale);
  }

  // The first miss is the interesting one — it says what was actually wrong with
  // the locale that was ASKED for, rather than with the last one tried.
  let reason: FallbackReason | undefined;
  const note = (r: FallbackReason) => {
    if (reason === undefined) reason = r;
  };

  for (const candidate of chain) {
    const catalog = catalogs(candidate);
    if (catalog === undefined) {
      note("resource-missing");
      continue;
    }
    const entry = catalog[key];
    if (entry === undefined) {
      note("key-missing");
      continue;
    }
    if (entry === "") {
      note("key-empty");
      continue;
    }
    const formatted = format(entry, candidate, opts);
    if (formatted === undefined) {
      note("invalid-message");
      continue;
    }
    return reason === undefined
      ? { text: formatted, from: candidate }
      : { text: formatted, from: candidate, fallback: reason };
  }

  // Nothing resolved: the Blueprint's own words, formatted in the requested
  // locale so plurals and numbers inside them still read correctly.
  const text = format(fallbackText, locale, opts) ?? fallbackText;
  return { text, fallback: reason ?? "key-missing" };
}

function format(message: string, locale: string, opts: ResolveOptions): string | undefined {
  let failed = false;
  const onError = (error: unknown): void => {
    failed = true;
    opts.onIssue?.({ kind: "malformed", locale, message, error });
  };
  try {
    const out = formatMessage(message, locale, opts.params ?? {}, onError);
    // A malformed message makes formatMessage return the raw source rather than
    // throw. Treated as a miss here so resolution keeps walking the chain — a
    // translator's broken ICU should fall back to working English, not ship
    // "{count, plural" to a reader.
    return failed ? undefined : out;
  } catch {
    // formatMessage is already total; this guards a pathological params object.
    return undefined;
  }
}
