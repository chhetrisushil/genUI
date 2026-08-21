import { formatListWith, formatRelativeWith } from "./format.js";
import { type Catalog, I18n } from "./i18n.js";

export { msg } from "./i18n.js";
import type { LocaleManifest } from "./manifest.js";
import { SOURCE_LOCALE, negotiateLocale } from "./negotiate.js";

// The browser half: one locale per document, so a module singleton is the right
// shape here (unlike the server — see ./node.ts). Catalogues are fetched at runtime
// rather than bundled, so the translation team can ship a new locale by dropping a
// file on the server; no client rebuild, no redeploy.

const STORAGE_KEY = "genui.locale";

/** The process-wide instance every client surface translates against. */
export const i18n = new I18n();

/**
 * Translate English source text into the active locale.
 *
 * This is the function the extractor scans for, so the first argument must be a
 * literal — `t(someVariable)` cannot be extracted and will never be translated.
 */
export const t = i18n.t;

/**
 * Join a list using the active locale's punctuation and conjunction. Prefer this to
 * `items.join(", ")`, which hard-codes English.
 */
export function formatList(
  items: readonly string[],
  type: "conjunction" | "disjunction" | "unit" = "conjunction"
): string {
  return formatListWith(items, i18n.locale, type);
}

/** "3 minutes ago" in the active locale. Prefer this to hand-built relative time. */
export function formatRelative(when: Date | string | number): string {
  return formatRelativeWith(when, i18n.locale);
}

/** Current locale tag. Reads live; do not cache across a locale change. */
export function currentLocale(): string {
  return i18n.locale;
}

/** Re-render hook. Returns an unsubscribe function. */
export function onLocaleChange(listener: (locale: string) => void): () => void {
  return i18n.subscribe(listener);
}

// ---------------------------------------------------------------- fetching

/**
 * Where locale files are served from. Empty means same-origin, which covers the SPA
 * and the authoring app; the distributable `<genui-page>` embed runs on a third-party
 * origin and sets this to its `base-url` so it fetches from the genUI host instead.
 */
let baseUrl = "";

export function setLocaleBaseUrl(url: string): void {
  const trimmed = url.replace(/\/+$/, "");
  if (trimmed === baseUrl) return;
  baseUrl = trimmed;
  catalogs.clear();
  manifestPromise = undefined;
}

// A locale file is immutable for the life of the page, so fetch each at most once.
// Promises (not resolved values) are cached so concurrent callers share one request.
const catalogs = new Map<string, Promise<Catalog>>();
let manifestPromise: Promise<LocaleManifest> | undefined;

async function fetchJson<T>(path: string): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Locales the server currently has files for. Cached for the life of the page. */
export function loadManifest(): Promise<LocaleManifest> {
  if (manifestPromise === undefined) {
    manifestPromise = fetchJson<LocaleManifest>("/locales/index.json").catch((err) => {
      // Losing the manifest costs the picker, not the app: English still renders.
      console.warn("[i18n] could not load the locale manifest", err);
      return { locales: [SOURCE_LOCALE] };
    });
  }
  return manifestPromise;
}

export function loadCatalog(locale: string): Promise<Catalog> {
  let pending = catalogs.get(locale);
  if (pending === undefined) {
    pending =
      locale === SOURCE_LOCALE
        ? // English needs no file: every key already IS its English text, and t()
          // falls back to the key. Skipping the fetch keeps first paint free of it.
          Promise.resolve<Catalog>({})
        : fetchJson<Catalog>(`/locales/${encodeURIComponent(locale)}.json`).catch((err) => {
            console.warn(`[i18n] could not load the ${locale} catalogue`, err);
            return {} as Catalog;
          });
    catalogs.set(locale, pending);
  }
  return pending;
}

// ---------------------------------------------------------------- selection

/**
 * Preference order: an explicit `?locale=` override, then the user's saved choice,
 * then what the browser asks for.
 *
 * The query override is what makes a published/shared link presentable in a chosen
 * language, and what lets anyone check a translation without changing their own
 * browser settings.
 */
export function preferredLocales(): string[] {
  const wanted: string[] = [];
  try {
    const override = new URLSearchParams(location.search).get("locale");
    if (override) wanted.push(override);
  } catch {
    /* no location (tests, workers) — fall through to the other sources */
  }
  const saved = readStored();
  if (saved !== null) wanted.push(saved);
  wanted.push(...(navigator.languages ?? [navigator.language]).filter(Boolean));
  wanted.push(SOURCE_LOCALE);
  return wanted;
}

function readStored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null; // Safari private mode, or storage blocked in an embed iframe.
  }
}

function writeStored(locale: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* persistence is a nicety; the locale still applies for this page */
  }
}

/**
 * Resolve the locale to use, load its catalogue, and activate it.
 *
 * Call once at startup. Awaiting it before first paint avoids a flash of English;
 * for English itself it resolves without a network round trip.
 */
export async function initLocale(): Promise<string> {
  const { locales } = await loadManifest();
  const wanted = preferredLocales();
  const locale = negotiateLocale(wanted, locales);
  requested = firstFormattable(wanted) ?? locale;
  await applyLocale(locale, { persist: false });
  return locale;
}

/** Switch locale at runtime (the picker). Persists the choice by default. */
export async function setLocale(locale: string): Promise<void> {
  requested = firstFormattable([locale]) ?? locale;
  await applyLocale(locale, { persist: true });
}

// ── The reader's locale, as distinct from the catalogue's ────────────────────
//
// Two different questions, and conflating them costs quality for no reason:
//
//   which language are the WORDS in?   → a locale we actually ship a file for
//   how should NUMBERS and DATES look? → whatever the reader asked for
//
// Intl carries data for essentially every locale without us shipping anything, so
// a German reader with no de.json should get English words and GERMAN numbers —
// not English numbers as well. Losing 1.234,56 because nobody has translated
// "Publish" yet is a self-inflicted downgrade (PRD §5.6: a localization gap may
// cost language quality, not everything else).

let requested: string | undefined;

/**
 * The locale to FORMAT in: what the reader asked for, whether or not it has a
 * catalogue. Falls back to the active message locale before startup has run.
 */
export function formattingLocale(): string {
  return requested ?? i18n.locale;
}

/** The first tag Intl will actually accept, so a junk `?locale=` cannot reach it. */
function firstFormattable(tags: readonly string[]): string | undefined {
  for (const tag of tags) {
    try {
      if (Intl.getCanonicalLocales(tag).length > 0) return tag;
    } catch {
      // Malformed tag — try the next preference.
    }
  }
  return undefined;
}

async function applyLocale(locale: string, opts: { persist: boolean }): Promise<void> {
  const catalog = await loadCatalog(locale);
  i18n.activate(locale, catalog);
  if (opts.persist) writeStored(locale);
  // Keep the document in step: assistive tech and the browser's own hyphenation and
  // font selection all key off <html lang>, not off our catalogue.
  try {
    document.documentElement.lang = locale;
    document.documentElement.dir = isRtl(locale) ? "rtl" : "ltr";
  } catch {
    /* no DOM (tests) */
  }
}

const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur", "ps", "yi", "dv", "ckb"]);

/** Right-to-left script? Uses Intl where available, with a static fallback. */
export function isRtl(locale: string): boolean {
  try {
    // getTextInfo is the modern spelling; textInfo is the older one still shipping
    // in some engines. Neither exists everywhere, hence the language-list fallback.
    const loc = new Intl.Locale(locale) as Intl.Locale & {
      getTextInfo?: () => { direction?: string };
      textInfo?: { direction?: string };
    };
    const info = loc.getTextInfo?.() ?? loc.textInfo;
    if (info?.direction !== undefined) return info.direction === "rtl";
    return RTL_LANGUAGES.has(loc.language);
  } catch {
    return RTL_LANGUAGES.has(locale.split("-")[0].toLowerCase());
  }
}

export {
  type ClientLocalizationReport,
  flush as flushLocalizationReports,
  setLocalizationReportEndpoint,
  startLocalizationReporting,
} from "./report.js";
