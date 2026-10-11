import { SOURCE_LOCALE, mintKey, scopeFor } from "@genui/i18n";
import type {
  CanonicalDataShape,
  ChatMessage,
  HydrationResponse,
  TranslatableText,
} from "@genui/shared";
import {
  applyDataText,
  collectDataText,
  hydrationErrorFor,
  mergeTranslatable,
} from "@genui/shared";
import { serverI18n } from "../i18n";
import { recordLocalizationDemand, recordLocalizationEvent } from "../observability/localization";

// ── Localizing GENERATED dashboard content ───────────────────────────────────
//
// A dashboard's own words — its titles, notes and measure names — are written by a
// model at runtime, so unlike the chrome they cannot be extracted from source at
// build time. They are still translated the SAME way: `pnpm i18n:extract-content`
// walks the stored dashboards and merges their strings into locales/en.json, the
// translation team returns locales/<tag>.json, and rendering looks the text up
// there. (Separate from `i18n:extract`, which scans the source — running the two
// together would merge a developer's local test dashboards into the catalogue.)
//
// So the lookup is simply:
//
//   1. locales/<tag>.json   the team's word
//   2. the English source   until they have returned one
//
// No model is involved in rendering, deliberately. Translating on demand meant an
// unpredictable per-view cost, a machine-quality first impression, and — when the
// model was unavailable — a failed call repeated on every single render. A locale
// file is a thing you can review, diff and ship.
//
// Applied as a PROJECTION at read time. The stored blueprint is never rewritten, so
// it stays canonically English, its content-addressed versionHash is untouched, and
// a blueprint saved long before any of this existed renders in a new language with
// no migration — every locale is a view of the same artifact.

/** A string longer than this is prose, not a label; it is left alone. */
const MAX_TEXT_LENGTH = 2_000;

/**
 * The translation of `text` in a `resolveTranslations` map, own entries only: text that names
 * an Object.prototype member ("constructor", "toString") is text, never the inherited member.
 */
export function translationOf(
  map: Readonly<Record<string, string>>,
  text: string
): string | undefined {
  return Object.hasOwn(map, text) ? map[text] : undefined;
}

/** Nothing to do at all: this locale IS the source text. */
export function isSourceLocale(locale: string): boolean {
  return locale.toLowerCase() === SOURCE_LOCALE;
}

/**
 * Resolve a set of source strings into `source → translated`.
 *
 * Only returns what the catalogue has. A string with no entry is absent from the
 * map, and the projection leaves it as its English self — so an incomplete locale
 * file degrades string by string rather than leaving holes.
 */
export function resolveTranslations(
  items: readonly TranslatableText[],
  locale: string
): Record<string, string> {
  // Null-prototype: the keys are model-written text, so "__proto__" must be an entry (a plain
  // object's setter would swallow it) and "constructor" must not read Object.prototype's.
  const resolved: Record<string, string> = Object.create(null);
  if (isSourceLocale(locale) || items.length === 0) return resolved;
  const catalogue = serverI18n.catalog(locale);
  const entry = (k: string | undefined): string | undefined => {
    if (k === undefined || !Object.hasOwn(catalogue, k)) return undefined;
    const hit = catalogue[k];
    return typeof hit === "string" && hit !== "" ? hit : undefined;
  };
  // A locale with no file at all is one fact about the deployment, not one fact
  // per string — recorded once here rather than N times in the loop below.
  const haveCatalogue = Object.keys(catalogue).length > 0;
  if (!haveCatalogue) {
    recordLocalizationEvent({ kind: "resource_missing", locale });
  }
  let misses = 0;

  for (const item of items) {
    if (item.text.length > MAX_TEXT_LENGTH) continue;
    // A message with a key is looked up by that key FIRST, then by its English
    // text — and is recorded under whichever one hit, because that is what the
    // applier will look it up by. Keys can then be adopted message by message
    // instead of all at once.
    const byKey = entry(item.key);
    if (byKey !== undefined && item.key !== undefined) {
      resolved[item.key] = byKey;
      continue;
    }

    // The DERIVED key, for the case that is actually the common one: a stored
    // layout of bare strings, and a catalogue keyed the way the Specification
    // asked a translator to key it.
    //
    // Without this the two halves of the system disagree. `specFromLayout` mints
    // `widget.gross_revenue` and the handoff package tells the translation team
    // to use it; a returned file keyed exactly as instructed would then resolve
    // NOTHING here, because this looked up "Gross revenue". The dashboard would
    // render English and every check upstream would report full coverage.
    //
    // Deriving works because minting is a pure function of the words and the
    // slot — the same input the spec had, so the same key comes out, with no
    // shared state between the two.
    //
    // Recorded under the TEXT rather than the key: for a bare string that is
    // what the applier will look the substitution up by.
    if (item.key === undefined) {
      const byDerived = entry(mintKey(item.text, scopeFor(item.where)));
      if (byDerived !== undefined) {
        resolved[item.text] = byDerived;
        continue;
      }
    }

    const byText = entry(item.text);
    if (byText !== undefined) {
      resolved[item.text] = byText;
      continue;
    }
    // Fell through to the English source. Invisible to the reader by design,
    // which is exactly why it is counted (PRD §45).
    misses++;
    if (haveCatalogue) {
      recordLocalizationEvent({
        kind: "key_missing",
        locale,
        key: item.key ?? item.text,
      });
    }
  }
  recordLocalizationDemand(locale, items.length, misses);
  return resolved;
}

// ── The projections callers use ──────────────────────────────────────────────

/** A hydration payload with its measure names rendered in `locale`. */
export function localizeData<T extends Record<string, CanonicalDataShape | undefined>>(
  data: T,
  locale: string
): T {
  if (isSourceLocale(locale)) return data;
  const map = resolveTranslations(collectDataText(data), locale);
  return Object.keys(map).length === 0 ? data : applyDataText(data, map);
}

/**
 * A hydration response with its measure names rendered in `locale`.
 *
 * Resolves across the WHOLE batch rather than per widget, so a page whose six
 * widgets all say "Revenue" costs one lookup and one cache entry, not six.
 */
export function localizeHydration(
  input: HydrationResponse,
  locale: string,
  /** The request's translator: a failed widget's text is rendered from its PUBLIC code. */
  t?: (key: string) => string
): HydrationResponse {
  const withErrors: HydrationResponse =
    t === undefined
      ? input
      : {
          ...input,
          results: input.results.map((r) =>
            r.errorCode === undefined ? r : { ...r, error: hydrationErrorFor(r, t) }
          ),
        };
  const response = withErrors;
  if (isSourceLocale(locale)) return response;
  const byHandle: Record<string, CanonicalDataShape | undefined> = {};
  for (const r of response.results) byHandle[r.opaqueHandle] = r.data;
  const map = resolveTranslations(collectDataText(byHandle), locale);
  if (Object.keys(map).length === 0) return response;
  const localized = applyDataText(byHandle, map);
  return {
    ...response,
    results: response.results.map((r) =>
      r.data === undefined ? r : { ...r, data: localized[r.opaqueHandle] }
    ),
  };
}

/**
 * A conversation with the agent's side rendered in `locale`.
 *
 * The USER's own messages are left exactly as typed. Someone who wrote a prompt in
 * English and then switched the picker to German meant those words; rewriting their
 * side of a conversation back at them would be wrong, and it would also break the
 * relationship between what they asked for and what the agent replied.
 */
export function localizeChat<T extends ChatMessage>(messages: readonly T[], locale: string): T[] {
  if (isSourceLocale(locale)) return [...messages];
  const agentSide = messages.filter((m) => m.author !== "user");
  const items: TranslatableText[] = [];
  for (const m of agentSide) {
    if (m.text.trim() !== "") items.push({ text: m.text, origin: "authored" });
    if (m.action?.label) items.push({ text: m.action.label, origin: "authored" });
  }
  if (items.length === 0) return [...messages];

  const map = resolveTranslations(items, locale);
  if (Object.keys(map).length === 0) return [...messages];
  return messages.map((m) =>
    m.author === "user"
      ? m
      : {
          ...m,
          text: translationOf(map, m.text) ?? m.text,
          ...(m.action && {
            action: { ...m.action, label: translationOf(map, m.action.label) ?? m.action.label },
          }),
        }
  );
}

/**
 * Localize any response body that carries generated content: its hydration `data` (measure names)
 * and its `agentSummary`.
 *
 * Localizing the READ paths was not enough, and the reason is worth stating: a generate, a refine
 * and a remap all RETURN the data they just produced, and the client renders from that response
 * rather than re-reading it. So a dashboard could be created in German and come back English until
 * something happened to refetch it. (The dashboard's own text rides the compiled Blueprint, which
 * is localized at compile time; no response carries a legacy `layout` any more, 6.3 D1a.)
 *
 * One function over the whole body rather than a call per field, because the fields are what get
 * forgotten. Everything it finds is resolved in a SINGLE pass.
 */
export function localizeGenerated<T>(body: T, locale: string): T {
  if (body === null || typeof body !== "object") return body;
  const source = body as Record<string, unknown>;

  const data = isShapeMap(source.data) ? source.data : undefined;
  const summary = typeof source.agentSummary === "string" ? source.agentSummary : undefined;
  if (data === undefined && summary === undefined) return body;
  if (isSourceLocale(locale)) return body;

  const items: TranslatableText[] = [
    ...(data ? collectDataText(data) : []),
    ...(summary !== undefined && summary !== ""
      ? [{ text: summary, origin: "authored" as const }]
      : []),
  ];
  const map = resolveTranslations(mergeTranslatable(items), locale);
  if (Object.keys(map).length === 0) return body;

  return {
    ...source,
    ...(data && { data: applyDataText(data, map) }),
    ...(summary !== undefined && { agentSummary: translationOf(map, summary) ?? summary }),
  } as T;
}

function isShapeMap(value: unknown): value is Record<string, CanonicalDataShape> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(
    (v) => v !== null && typeof v === "object" && typeof (v as { type?: unknown }).type === "string"
  );
}

/**
 * One free-standing string — an agent's change summary, a chat message.
 *
 * Authored by us or by the agent, never by a tool, so it needs no fence.
 */
export function localizeText(text: string, locale: string): string {
  if (isSourceLocale(locale) || text.trim() === "") return text;
  const map = resolveTranslations([{ text, origin: "authored" }], locale);
  return translationOf(map, text) ?? text;
}
