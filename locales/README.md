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

**The language picker only appears once there are two languages** — a dropdown with
one option is worse than none — so on a default install it is deliberately hidden.
The server says which languages it is offering at boot:

```
[genui] locales: en, de, fr
```

To offer a language before its catalogue exists, list it in `GENUI_LOCALES`
(generated dashboard content is translated at runtime, so it needs no file):

```bash
GENUI_LOCALES=de,fr pnpm dev
```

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

## Two kinds of text

Everything above is **chrome** — the words in our source, known at build time,
extracted into `en.json` for you to translate.

A generated dashboard also contains **content**: titles, notes and measure names an
LLM writes at runtime, per dashboard. Those can never be handed over in advance,
so they are translated on demand and cached. The lookup is:

```
1. locales/<tag>.json     your word, and it wins
2. the translation cache  machine-translated, cached forever, shared system-wide
3. the English source     whenever neither has it
```

**Your file governs both.** Because the key is the English text, a term you rule on
in `de.json` is found by the same lookup whether it came from our source or from a
model. That is how a glossary works here: put "Revenue": "Erlöse" in `de.json` and
every generated dashboard that ever says "Revenue" says "Erlöse", with no
coordination and no extraction step.

Nothing about a dashboard is rewritten in storage — each language is a view of the
same English artifact, which is also why a dashboard saved a year ago renders in a
language added today.

### What is never translated

Data is not text. Table cells, a bar chart's categories, product and customer names,
and the options in a dropdown all pass through byte-for-byte, in every language —
translating them would corrupt the data or submit the wrong value back to a backend.
Column headers and series names DO translate: they are names, not data.

### When it happens

Lazily, on first view — the first viewer of a page in a new language waits on one
model call, everyone after them hits the cache, and a locale nobody opens costs
nothing.

**Publishing warms it ahead of time.** Publishing a dashboard (or promoting a
blueprint to production) translates that page into the supported locales in the
background, so by the time a link is shared the wait is already paid. It never slows
a publish down and never fails one — a warm that did not happen just means the first
viewer pays what they would have paid anyway.

`GENUI_PREWARM_LOCALES` narrows it (`de,fr`) or turns it off (`off`).

### Content that already existed

Nothing needs migrating: the projection happens on read, so a dashboard or blueprint
saved before any of this shipped already renders in a new language, and its stored
bytes are untouched.

What older content lacks is a WARM cache — publishing only warms pages published
from then on. `pnpm i18n:backfill` walks everything already published and warms it
in one pass:

```
pnpm i18n:backfill -- --dry-run     # what it would cost, before spending it
pnpm i18n:backfill                  # do it
```

It deduplicates across the whole estate before translating anything, which is what
makes it cheap — on a real corpus, 1,566 strings across 79 dashboards collapsed to
39 distinct phrases, or one model call per language. It is idempotent, so it is safe
to re-run and an interrupted run resumes where it stopped.

`--locales de,fr` narrows it, `--include-drafts` covers unpublished work too, and
`--limit N` caps how much it takes on in one go.

### Correcting the machine

A machine translation is a placeholder with a long life. To fix one, put the right
word in `locales/<tag>.json`: it outranks the cache from the next request, and the
cache will never overwrite it.

## Picking a locale at runtime

| Surface | How the locale is chosen |
| --- | --- |
| Web / authoring | `?locale=` → saved picker choice → `navigator.languages` → `en` |
| Published & embedded pages | `?locale=` → the visitor's browser |
| HTTP API errors | `?locale=` → `Accept-Language` |
| MCP-embedded dashboards | `GENUI_MCP_LOCALE` (no per-caller signal exists) |
| Slack bot | `GENUI_SLACK_LOCALE` (workspace-level) |
| TUI / terminal renderer | `GENUI_LOCALE` → `LC_ALL` / `LC_MESSAGES` / `LANG` |

A locale is offerable as soon as it has a file here. To support one BEFORE you have
translated it — content gets machine-translated, chrome stays English string by
string — list it in `GENUI_LOCALES` (comma-separated). Dropping the file in later
takes effect without a restart.

Set `GENUI_LOCALES_DIR` to serve catalogues from somewhere other than this directory.
