import * as fs from "node:fs";
import * as path from "node:path";
import { type Catalog, I18n, type TranslateFn } from "./i18n.js";
import type { LocaleManifest } from "./manifest.js";
import { SOURCE_LOCALE, negotiateLocale, parseAcceptLanguage } from "./negotiate.js";

// The server half. Unlike the browser there is no ambient "current locale" here:
// one process serves every locale at once, so a module singleton would leak one
// request's language into another's response. Everything below is per-locale and
// resolved from the request.

/**
 * Repo-root `locales/`, the single catalogue directory every surface reads.
 *
 * Found by walking up from the working directory to the workspace root rather than
 * from this module's own path: the server, the TUI and the extractor each start from
 * a different directory, and this package is built as ESM but consumed from a
 * CommonJS server, so `__dirname` is not reliably available.
 */
export function defaultLocalesDir(): string {
  const fromEnv = process.env.GENUI_LOCALES_DIR;
  if (fromEnv !== undefined && fromEnv !== "") return path.resolve(fromEnv);
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return path.join(dir, "locales");
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(process.cwd(), "locales");
    dir = parent;
  }
}

export interface ServerI18n {
  /** Locale tags with a catalogue file present, source locale first. */
  available(): string[];
  manifest(): LocaleManifest;
  /** Raw catalogue for a locale, for serving over HTTP. `{}` when absent. */
  catalog(locale: string): Catalog;
  /** Best available match for a preference list (e.g. a parsed Accept-Language). */
  resolve(preferred: readonly string[]): string;
  /** A translator bound to one locale. Cheap — cached per locale. */
  forLocale(locale: string): TranslateFn;
  /** Convenience: resolve the locale from a request's headers, then bind. */
  forRequest(headers: { "accept-language"?: string | string[] }, override?: string): Translator;
  /** Drop cached catalogues so edited locale files are picked up without a restart. */
  reload(): void;
}

export interface Translator {
  locale: string;
  t: TranslateFn;
}

interface Options {
  dir?: string;
  /**
   * Re-stat the directory at most this often (ms). Catalogues are hot data on
   * every request, but the translation team drops in new files without a deploy,
   * so we cannot cache the listing forever either.
   */
  rescanMs?: number;
}

/**
 * The locale a command-line process should use, from the environment.
 *
 * `GENUI_LOCALE` wins so a run can be forced into any language; otherwise the
 * POSIX locale variables are read in their conventional precedence and stripped of
 * the encoding/modifier suffixes they carry (`de_AT.UTF-8@euro` → `de-AT`).
 */
export function envLocales(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = [env.GENUI_LOCALE, env.LC_ALL, env.LC_MESSAGES, env.LANG];
  return (
    raw
      .filter((v): v is string => typeof v === "string" && v !== "")
      .map((v) => v.split(".")[0].split("@")[0].replace(/_/g, "-"))
      // "C" and "POSIX" mean "no locale", not a language.
      .filter((v) => v !== "" && v !== "C" && v !== "POSIX")
  );
}

/**
 * A translator for a single-locale process (the TUI, the terminal renderer).
 *
 * Unlike the HTTP server, a CLI really does have one locale for its whole life, so
 * this resolves it once at startup and hands back a bound `t`.
 */
export function createCliI18n(options: Options & { locale?: string } = {}): Translator {
  const i18n = createServerI18n(options);
  const preferred = options.locale !== undefined ? [options.locale] : envLocales();
  const locale = i18n.resolve(preferred);
  return { locale, t: i18n.forLocale(locale) };
}

export function createServerI18n(options: Options = {}): ServerI18n {
  const dir = options.dir ?? defaultLocalesDir();
  const rescanMs = options.rescanMs ?? 30_000;

  const catalogs = new Map<string, Catalog>();
  const translators = new Map<string, TranslateFn>();
  let locales: string[] | undefined;
  let scannedAt = 0;

  function scan(): string[] {
    const now = Date.now();
    if (locales !== undefined && now - scannedAt < rescanMs) return locales;
    let found: string[] = [];
    try {
      found = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".json") && f !== "index.json")
        .map((f) => f.slice(0, -".json".length))
        .sort();
    } catch {
      // No locales directory at all — English still works, since every key is its
      // own English text. Deploying without translations must not break the server.
      found = [];
    }
    // The source locale is always offered whether or not en.json exists: t() falls
    // back to the key, so English is servable from an empty catalogue.
    const tags = found.includes(SOURCE_LOCALE) ? found : [SOURCE_LOCALE, ...found];
    locales = [SOURCE_LOCALE, ...tags.filter((l) => l !== SOURCE_LOCALE)];
    scannedAt = now;
    return locales;
  }

  function readCatalog(locale: string): Catalog {
    const cached = catalogs.get(locale);
    if (cached !== undefined) return cached;
    let parsed: Catalog = {};
    // Reject anything that is not a bare locale tag before touching the filesystem:
    // this value reaches us from a URL, so `../../etc/passwd` must never form a path.
    if (/^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})*$/.test(locale)) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, `${locale}.json`), "utf8"));
        if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
          // Keep only string values; a locale file is flat by contract, and a nested
          // object here would otherwise reach t() and render as "[object Object]".
          parsed = Object.fromEntries(
            Object.entries(raw as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string"
            )
          );
        }
      } catch {
        parsed = {}; // missing or malformed → English
      }
    }
    catalogs.set(locale, parsed);
    return parsed;
  }

  return {
    available: scan,
    manifest: () => ({ locales: scan() }),
    catalog: readCatalog,
    resolve: (preferred) => negotiateLocale(preferred, scan()),
    forLocale(locale) {
      let t = translators.get(locale);
      if (t === undefined) {
        t = new I18n({ locale, catalog: readCatalog(locale) }).t;
        translators.set(locale, t);
      }
      return t;
    },
    forRequest(headers, override) {
      const header = headers["accept-language"];
      const preferred = [
        ...(override !== undefined && override !== "" ? [override] : []),
        ...parseAcceptLanguage(Array.isArray(header) ? header.join(",") : header),
      ];
      const locale = negotiateLocale(preferred, scan());
      return { locale, t: this.forLocale(locale) };
    },
    reload() {
      catalogs.clear();
      translators.clear();
      locales = undefined;
      scannedAt = 0;
    },
  };
}
