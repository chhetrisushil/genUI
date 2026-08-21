import { type FormatParams, formatMessage } from "./format.js";
import { SOURCE_LOCALE } from "./negotiate.js";

/**
 * A locale file: English source string → translated string.
 *
 * The key IS the English text. That is the whole handoff contract with the
 * translation team: we publish `locales/en.json`, they return `locales/<tag>.json`
 * with the same keys. The consequence to keep in mind is that editing English copy
 * mints a NEW key and orphans the old translations — which is why the extractor
 * reports added/removed keys instead of silently rewriting the file.
 */
export type Catalog = Record<string, string>;

/** Loads the catalogue for one locale. Resolves to `{}` when the locale has no file. */
export type CatalogLoader = (locale: string) => Promise<Catalog>;

/**
 * Mark a string for extraction without translating it here (gettext's `N_()`).
 *
 * For text produced in one place and rendered in another — a progress stage the
 * server pushes over SSE, say. The server has no viewer locale to translate into, so
 * it sends the English text; the receiving client calls `t(value)` on it. Wrapping
 * the literal in `msg()` is what puts the key in the catalogue, so the dynamic `t()`
 * at the other end is guaranteed to find a translation.
 *
 * Returns its argument unchanged.
 */
export function msg(message: string): string {
  return message;
}

export type TranslateFn = (message: string, params?: FormatParams) => string;

export interface I18nOptions {
  locale?: string;
  catalog?: Catalog;
  /** Called for missing keys and malformed messages. Defaults to a dev-only console warning. */
  onIssue?: (issue: I18nIssue) => void;
}

export interface I18nIssue {
  kind: "missing" | "malformed";
  locale: string;
  message: string;
  error?: unknown;
}

/**
 * One locale's worth of translation state.
 *
 * Deliberately an instance, not a module singleton: the browser apps do use a shared
 * singleton (one locale per document), but the server serves many locales
 * concurrently and must hold one of these per request. See `createServerI18n`.
 */
export class I18n {
  private currentLocale: string;
  private currentCatalog: Catalog;
  private readonly listeners = new Set<(locale: string) => void>();
  private readonly onIssue: (issue: I18nIssue) => void;
  private readonly observers = new Set<(issue: I18nIssue) => void>();

  constructor(options: I18nOptions = {}) {
    this.currentLocale = options.locale ?? SOURCE_LOCALE;
    this.currentCatalog = options.catalog ?? {};
    this.onIssue = options.onIssue ?? defaultIssueHandler;
    // Bound at construction so `const { t } = i18n` and `t` passed as a callback both
    // work — components destructure it constantly.
    this.t = this.t.bind(this);
  }

  /**
   * Subscribe to translation problems after construction.
   *
   * Separate from the constructor's `onIssue`, which is a policy the OWNER of the
   * instance sets (log, throw, ignore). This is for bystanders — telemetry, an
   * authoring panel showing which strings fell back — who must be able to watch
   * without taking that policy over. Returns an unsubscribe.
   */
  observe(sink: (issue: I18nIssue) => void): () => void {
    this.observers.add(sink);
    return () => this.observers.delete(sink);
  }

  private report(issue: I18nIssue): void {
    this.onIssue(issue);
    for (const observer of this.observers) {
      try {
        observer(issue);
      } catch {
        // One bad observer must not stop the others, or the render.
      }
    }
  }

  get locale(): string {
    return this.currentLocale;
  }

  get catalog(): Catalog {
    return this.currentCatalog;
  }

  /**
   * Translate `message` (English source text) into the active locale.
   *
   * Falls back to the English source whenever the key is absent or the translation
   * is blank, so an incomplete locale file degrades string-by-string instead of
   * leaving holes in the UI.
   */
  t(message: string, params?: FormatParams): string {
    const translated = this.currentCatalog[message];
    let text: string;
    if (typeof translated === "string" && translated !== "") {
      text = translated;
    } else {
      text = message;
      if (this.currentLocale !== SOURCE_LOCALE) {
        this.report({ kind: "missing", locale: this.currentLocale, message });
      }
    }
    return formatMessage(text, this.currentLocale, params, (error) =>
      this.report({ kind: "malformed", locale: this.currentLocale, message: text, error })
    );
  }

  /** Swap in a locale and its catalogue, then notify subscribers to re-render. */
  activate(locale: string, catalog: Catalog): void {
    if (this.currentLocale === locale && this.currentCatalog === catalog) return;
    this.currentLocale = locale;
    this.currentCatalog = catalog;
    for (const listener of [...this.listeners]) listener(locale);
  }

  /** Subscribe to locale changes. Returns an unsubscribe function. */
  subscribe(listener: (locale: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

// Missing keys are normal and expected while a locale is being translated, so this
// is a once-per-key warning in dev and silence in production — never an exception.
const warned = new Set<string>();

function isDev(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.NODE_ENV;
  return env !== "production";
}

function defaultIssueHandler(issue: I18nIssue): void {
  if (!isDev()) return;
  const key = `${issue.kind}:${issue.locale}:${issue.message}`;
  if (warned.has(key)) return;
  warned.add(key);
  if (issue.kind === "missing") {
    console.warn(`[i18n] no ${issue.locale} translation for: ${JSON.stringify(issue.message)}`);
  } else {
    console.warn(`[i18n] malformed message in ${issue.locale}: ${issue.message}`, issue.error);
  }
}
