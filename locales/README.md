# Locales

Every user-facing string in genUI, and the translations of them.

```
locales/
  en.json      generated from the source — the handoff artifact
  de.json      returned by the translation team
  fr.json      …
```

## The contract

**The key IS the English text.**

```jsonc
// en.json — generated, do not hand-edit
{
  "Generate": "Generate",
  "Showing {shown, number} of {total, number} rows": "Showing {shown, number} of {total, number} rows"
}
```

```jsonc
// de.json — authored by the translation team
{
  "Generate": "Erzeugen",
  "Showing {shown, number} of {total, number} rows": "{shown, number} von {total, number} Zeilen"
}
```

Same keys, translated values. A key that is missing, or whose value is `""`, falls
back to the English text — so an incomplete file degrades string by string and never
leaves a hole in the UI.

### The one thing to watch

Because the key is the English text, **editing English copy mints a new key** and
orphans every translation of the old wording. `pnpm i18n:extract` prints added and
removed keys precisely so a rename is visible as a `-`/`+` pair before it ships:

```
412 unchanged, +1 new, -1 gone
  + "Sign in"
  - "Log in"
```

Send that pair to the translation team as a rename, or the German for "Log in" is
simply lost.

## Shipping a new language

Drop the file in this directory. That is the whole deployment step — no client
rebuild, no redeploy:

- the server enumerates `locales/*.json` and serves the list at `/locales/index.json`
- the language picker in the app reads that list
- the client fetches `/locales/<tag>.json` when the locale is selected

File names are BCP-47 tags: `de`, `pt-BR`, `zh-Hant`. Matching falls back by
truncating subtags, so a `de` file also serves a browser asking for `de-AT`.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm i18n:extract` | Rebuild `en.json` from the source; print added/removed keys |
| `pnpm i18n:check` | CI gate — fail if `en.json` is out of date or a message is malformed |
| `pnpm i18n:status` | Per-locale coverage, and translations for text no longer in the product |
| `pnpm i18n:pseudo` | Write `en-XA.json`, a readable but obviously-not-English pseudo-locale |

`en.json` is generated. Never edit it by hand — change the `t("…")` call in the
source and re-extract.

## Placeholders

Values are [ICU MessageFormat](https://unicode-org.github.io/icu/userguide/format_parse/messages/).
Translators may reorder placeholders freely — that is the point of naming them — but
must keep the same set, and must keep the plural/select structure intact.

```jsonc
{
  // Simple substitution: reorder as the language needs.
  "Access: {regions} only": "Nur Zugriff auf: {regions}",

  // Plurals: use YOUR language's categories, not English's. Polish needs
  // one/few/many/other; Japanese needs only other. `#` is the number.
  "{count, plural, one {# row} other {# rows}}":
    "{count, plural, one {# wiersz} few {# wiersze} many {# wierszy} other {# wiersza}}",

  // Literal braces are escaped with apostrophes: '{' and '}'.
  "Use '{' as a token": "'{' als Token verwenden"
}
```

Numbers and dates are formatted for the target locale automatically
(`{n, number}`, `{d, date, medium}`) — `12,000` becomes `12.000` in German with no
work from the translator.

A malformed message never blanks a screen: it falls back to rendering the English
source, and `pnpm i18n:check` catches it before it ships.

## Testing without translations

```bash
pnpm i18n:pseudo          # writes en-XA.json
# then open the app with ?locale=en-XA
```

The pseudo-locale accents every letter and pads each string ~35% longer, so it
surfaces both **untranslated strings** (they stay plain English) and **layouts that
only fit English**. It is generated, not committed.

## Picking a locale at runtime

| Surface | How the locale is chosen |
| --- | --- |
| Web / authoring | `?locale=` → saved picker choice → `navigator.languages` → `en` |
| Published & embedded pages | `?locale=` → the visitor's browser |
| HTTP API errors | `?locale=` → `Accept-Language` |
| MCP-embedded dashboards | `GENUI_MCP_LOCALE` (no per-caller signal exists) |
| Slack bot | `GENUI_SLACK_LOCALE` (workspace-level) |
| TUI / terminal renderer | `GENUI_LOCALE` → `LC_ALL` / `LC_MESSAGES` / `LANG` |

Set `GENUI_LOCALES_DIR` to serve catalogues from somewhere other than this directory.
