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
/**
 * The default namespace, and the filename inside every locale folder.
 *
 * The layout is `locales/<locale>/<namespace>.json` (PRD §15, §17): the LOCALE is
 * the directory and the FILE NAME is the namespace, constant across languages. It
 * matters for the people doing the work — a translator opens `de-DE/genui.json`
 * against `en/genui.json` and diffs two files with the same name and the same
 * shape. The inverse layout (`de.json` beside `en.json`) makes every language a
 * differently-named file and gives a growing product nowhere to split.
 */
export const DEFAULT_NAMESPACE = "genui";

/** Files that live in locales/ and are not catalogues. */
const NOT_A_LOCALE = new Set(["index", "spec", "keys", "glossary", "policy"]);

/** A bare BCP-47-ish tag. Also the guard that keeps a URL out of the filesystem. */
function isLocaleTag(value: string): boolean {
  return /^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})*$/.test(value);
}

let warnedLegacy = false;

function warnLegacyOnce(tags: readonly string[]): void {
  if (warnedLegacy) return;
  warnedLegacy = true;
  console.warn(
    `[i18n] found flat locale file(s) ${tags.join(", ")} — the layout is now locales/<locale>/${DEFAULT_NAMESPACE}.json (locale is the folder). These are still read; move them so the translation team sees one filename per namespace.`
  );
}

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
  /**
   * Locale tags with a catalogue present, source locale first.
   *
   * `fresh` bypasses the rescan window for a caller that must not miss a newly
   * shipped locale — serving the manifest, in practice.
   */
  available(fresh?: boolean): string[];
  manifest(fresh?: boolean): LocaleManifest;
  /**
   * A locale's catalogue: every namespace it has, merged.
   *
   * Merged because a reader has one language, not one language per namespace —
   * `t()` should not need to know which file a string came from.
   */
  catalog(locale: string): Catalog;
  /** One namespace of one locale, as the file on disk holds it. */
  namespaceCatalog(locale: string, namespace: string): Catalog;
  /** Namespaces present for a locale (the source locale's, for a new language). */
  namespaces(locale?: string): string[];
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
  /**
   * Locales the product supports that have no catalogue file (yet).
   *
   * "Which files exist" is the right answer for CHROME — a locale with no file
   * renders English anyway — but it is the wrong one for GENERATED content, which
   * is translated at runtime and needs no catalogue at all. Listing a tag here
   * makes it negotiable and offerable before the translation team has shipped a
   * word: dashboard content arrives translated, and chrome falls back to English
   * string by string until the file lands.
   */
  additional?: readonly string[];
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

/**
 * A catalogue with no prototype. Its keys are source strings — some model-written — so a key
 * naming an Object.prototype member is a key like any other: on a plain `{}`, `"__proto__"`
 * would hit the prototype setter and vanish, and `"constructor" in {}` is already true.
 */
function emptyCatalog(): Catalog {
  return Object.create(null) as Catalog;
}

export function createServerI18n(options: Options = {}): ServerI18n {
  const dir = options.dir ?? defaultLocalesDir();
  const rescanMs = options.rescanMs ?? 30_000;

  // Catalogues are re-read when the FILE changes, not cached for the life of the
  // process: shipping a language is meant to be dropping in a file, and a locale
  // read once before its file existed would otherwise stay empty until a restart.
  // The mtime check is one stat, and only within the rescan window.
  interface CachedCatalog {
    catalog: Catalog;
    mtimeMs: number;
    checkedAt: number;
  }
  const catalogs = new Map<string, CachedCatalog>();
  const translators = new Map<string, TranslateFn>();
  let locales: string[] | undefined;
  let scannedAt = 0;

  function scan(fresh = false): string[] {
    const now = Date.now();
    if (!fresh && locales !== undefined && now - scannedAt < rescanMs) return locales;
    let found: string[] = [];
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      // A locale is a DIRECTORY holding one file per namespace (PRD §15, §17).
      found = entries
        .filter((e) => e.isDirectory() && isLocaleTag(e.name))
        .map((e) => e.name)
        .sort();
      // Layout before that change: `locales/de.json`. Still read, so upgrading the
      // server does not silently drop every language a deployment already had —
      // the symptom would be an entire locale quietly rendering English, which is
      // exactly the failure this system is built to make impossible.
      const legacy = entries
        .filter((e) => e.isFile() && e.name.endsWith(".json"))
        .map((e) => e.name.slice(0, -".json".length))
        // `spec`, `keys`, `glossary` and `policy` are all well-formed locale
        // TAGS as far as a regex is concerned, so without this the language
        // picker offered "spec" and "keys" as languages.
        .filter((name) => !NOT_A_LOCALE.has(name) && isLocaleTag(name));
      if (legacy.length > 0) {
        warnLegacyOnce(legacy);
        found = [...new Set([...found, ...legacy])].sort();
      }
    } catch {
      // No locales directory at all — English still works, since every key is its
      // own English text. Deploying without translations must not break the server.
      found = [];
    }
    // The source locale is always offered whether or not en.json exists: t() falls
    // back to the key, so English is servable from an empty catalogue. The same
    // reasoning extends to `additional` — a supported locale needs no file.
    const tags = [...found, ...(options.additional ?? [])];
    locales = [SOURCE_LOCALE, ...[...new Set(tags)].filter((l) => l !== SOURCE_LOCALE)];
    scannedAt = now;
    return locales;
  }

  /** One namespace file, with its own mtime cache. */
  function readNamespace(locale: string, namespace: string): Catalog {
    // Reject anything that is not a bare tag / plain name before touching the
    // filesystem: both reach us from a URL, so neither may form `../../etc/passwd`.
    if (!isLocaleTag(locale) || !/^[A-Za-z0-9_-]{1,64}$/.test(namespace)) return emptyCatalog();

    const id = `${locale}/${namespace}`;
    const now = Date.now();
    const cached = catalogs.get(id);
    if (cached !== undefined && now - cached.checkedAt < rescanMs) return cached.catalog;

    const file = path.join(dir, locale, `${namespace}.json`);
    const legacyFile = path.join(dir, `${locale}.json`);
    // 0 stands for "no file": a locale can be supported before its catalogue ships,
    // and the file appearing later is exactly the change this needs to notice.
    let mtimeMs = 0;
    let chosen = file;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      if (namespace === DEFAULT_NAMESPACE) {
        try {
          mtimeMs = fs.statSync(legacyFile).mtimeMs;
          chosen = legacyFile;
        } catch {
          /* absent in both layouts — mtime stays 0 */
        }
      }
    }
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      cached.checkedAt = now;
      return cached.catalog;
    }

    let parsed: Catalog = emptyCatalog();
    if (mtimeMs !== 0) {
      try {
        const raw = JSON.parse(fs.readFileSync(chosen, "utf8"));
        if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
          // A resource may be the flat `{ key: text }` map, or the §48.3 envelope
          // with its messages under `messages`. Both are read; the envelope is
          // what carries a version and a spec compatibility marker.
          const source =
            "messages" in raw && raw.messages !== null && typeof raw.messages === "object"
              ? (raw.messages as Record<string, unknown>)
              : (raw as Record<string, unknown>);
          // A value is either the translation itself, or the §48.3 entry that
          // carries it alongside the source hash it was translated against —
          // which is exactly what `i18n:package --import` writes.
          //
          // Reading only strings dropped every stamped entry SILENTLY: the file
          // was present, well-formed and fully translated, the catalogue came
          // back empty, and the page rendered English with nothing reporting a
          // problem. Anything that is neither is skipped, because a nested
          // object reaching t() renders as "[object Object]".
          parsed = emptyCatalog();
          for (const [key, value] of Object.entries(source)) {
            if (typeof value === "string") {
              parsed[key] = value;
            } else if (value !== null && typeof value === "object") {
              const message = (value as { message?: unknown }).message;
              if (typeof message === "string") parsed[key] = message;
            }
          }
        }
      } catch {
        parsed = emptyCatalog(); // malformed → English
      }
    }
    catalogs.set(id, { catalog: parsed, mtimeMs, checkedAt: now });
    translators.delete(locale);
    return parsed;
  }

  /** Namespaces present for a locale, or the source locale's as the template. */
  function namespacesOf(locale: string): string[] {
    if (!isLocaleTag(locale)) return [];
    try {
      const names = fs
        .readdirSync(path.join(dir, locale))
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -".json".length))
        .sort();
      if (names.length > 0) return names;
    } catch {
      /* no folder for this locale */
    }
    return [DEFAULT_NAMESPACE];
  }

  function readCatalog(locale: string): Catalog {
    const names = namespacesOf(locale);
    if (names.length === 1) return readNamespace(locale, names[0]);
    // Merged in name order so the result is deterministic. Namespaces are not
    // expected to collide; if they do, the first name wins rather than the
    // last-read, so adding a namespace cannot change an existing string.
    const merged: Catalog = emptyCatalog();
    for (const name of names) {
      for (const [k, v] of Object.entries(readNamespace(locale, name))) {
        if (!Object.hasOwn(merged, k)) merged[k] = v;
      }
    }
    return merged;
  }

  return {
    available: (fresh) => scan(fresh),
    // The manifest is what a client reads to build its language picker, and it is
    // requested about once per page load — so it re-reads the directory rather than
    // serving a listing taken up to `rescanMs` ago. A locale file dropped in appears
    // on the next page load, which is what "no redeploy" has to mean to be useful.
    manifest: (fresh = true) => ({ locales: scan(fresh) }),
    catalog: readCatalog,
    namespaceCatalog: readNamespace,
    namespaces: (locale = SOURCE_LOCALE) => namespacesOf(locale),
    resolve: (preferred) => negotiateLocale(preferred, scan()),
    forLocale(locale) {
      // readCatalog first: it invalidates the bound translator when the file has
      // changed, so this cannot hand back one built from a stale catalogue.
      const catalog = readCatalog(locale);
      let t = translators.get(locale);
      if (t === undefined) {
        t = new I18n({ locale, catalog }).t;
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
