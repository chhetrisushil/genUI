# Locales

## Layout

The **locale is the folder** and the **file name is the namespace**, constant
across languages:

```
locales/
  en/
    genui.json        ← the source: English, generated
  de-DE/
    genui.json        ← your translation, same name, same shape
  ja-JP/
    genui.json
```

So translating is: copy `en/genui.json` into a folder named for your locale and
replace the values. Diffing your file against the source is a diff of two files
with the same name, and a growing product can split into further namespaces
(`revenue-dashboard.json`) without renaming anything.

A resource may be the flat `{ key: text }` map, or the envelope with a version:

```json
{ "namespace": "genui", "locale": "de-DE", "version": "18",
  "messages": { "Publish": "Veröffentlichen" } }
```

Both are read. The envelope is what carries a version and a spec marker.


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
| `pnpm i18n:extract` | Refresh `en/genui.json` from the SOURCE — safe to run anywhere |
| `pnpm i18n:extract-content` | Refresh it from the STORED dashboards — needs the real database |
| `pnpm i18n:spec` | Write `locales/spec.json` + `locales/keys.json` (needs the real database) |
| `pnpm i18n:spec --diff` | What changed since the last spec, classified semantic / non-semantic |
| `pnpm i18n:spec --status=de` | What the `de` resource still owes: current / stale / missing / orphaned |
| `pnpm i18n:check` | CI gate — fail if a source string is missing, or a message is malformed |
| `pnpm i18n:status` | Per-locale coverage, and translations for text no longer in the product |
| `pnpm i18n:pseudo` | Write `en-XA/genui.json`, a readable but obviously-not-English pseudo-locale |

`en/genui.json` is generated and is the UNION of the two passes. Never edit it by hand —
change the `t("…")` call in the source, or the dashboard, and re-extract. Neither
pass deletes the other's keys, which is also why `i18n:check` only asserts that
source strings are PRESENT: CI has no dashboards and must not judge their keys.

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
pnpm i18n:pseudo          # writes en-XA/genui.json
# then open the app with ?locale=en-XA
```

The pseudo-locale accents every letter and pads each string ~35% longer, so it
surfaces both **untranslated strings** (they stay plain English) and **layouts that
only fit English**. It is generated, not committed.

## Two kinds of text, one file

**Chrome** is the copy in our source — extracted from `t("…")` calls.

**Content** is a dashboard's own words: its title, its widget titles, its notes and
the measure names on its charts and tables. An LLM writes those at runtime, per
dashboard, so they cannot be found by reading the source. They are read out of the
stored dashboards instead.

Both land in the same `en/genui.json`, and both are keyed by the English text — so a
phrase the two share ("Revenue", "Region") is one entry, translated once, applying
to both.

The two passes are deliberately separate commands, and both merge:

```bash
pnpm i18n:extract          # the source; run it anywhere
pnpm i18n:extract-content  # the stored dashboards; run it against real data
```

Run the second one against the real database only. On a developer's machine it
would sweep up whatever test dashboards happen to be sitting in the local one, and
those strings would reach you as product copy to translate.

### No model is involved

Rendering is a lookup: the locale file, or the English source. Nothing is machine
translated, so a dashboard's words are English until you have returned a file for
them, and then they are exactly what you wrote — no per-view cost, no drift, and
nothing that changes behind your back.

### What is never translated

Data is not text. Table cells, a bar chart's categories, product and customer names,
and the options in a dropdown pass through byte-for-byte in every language —
translating them would corrupt the data or submit the wrong value to a backend.
Column headers and series names DO translate: they are names, not data.

Nothing about a dashboard is rewritten in storage. Each language is a view of the
same English artifact, which is why a dashboard saved a year ago renders in a
language added today.

## Picking a locale at runtime

| Surface | How the locale is chosen |
| --- | --- |
| Web / authoring | `?locale=` → saved picker choice → `navigator.languages` → `en` |
| Published & embedded pages | `?locale=` → the visitor's browser |
| HTTP API errors | `?locale=` → `Accept-Language` |
| MCP-embedded dashboards | `GENUI_MCP_LOCALE` (no per-caller signal exists) |
| Slack bot | `GENUI_SLACK_LOCALE` (workspace-level) |
| TUI / terminal renderer | `GENUI_LOCALE` → `LC_ALL` / `LC_MESSAGES` / `LANG` |

A locale is offerable as soon as it has a file here. To offer one BEFORE you have
translated it — everything renders English until the file lands — list it in
`GENUI_LOCALES` (comma-separated). Dropping the file in later takes effect without
a restart.

Set `GENUI_LOCALES_DIR` to serve catalogues from somewhere other than this directory.


## The Specification

`en/genui.json` is the strings. `spec.json` is everything else you need to translate
them well, generated from the same dashboards:

```json
{
  "key": "Gross revenue",
  "sourceMessage": "Gross revenue",
  "type": "text",
  "context": "Widget title — one line, limited width",
  "uiLocation": "Dashboard > Gross revenue > title",
  "constraints": { "maxLines": 1 },
  "sourceHash": "b2bed1f4bb34e221"
}
```

`context` says what kind of string it is, `uiLocation` says where to find it on
screen, and `constraints` warns you how much room there is. For a message with
placeholders you also get `parameters` — the names your translation must keep,
because one dropped leaves a hole in the sentence and one invented renders
literally.

### sourceHash, and knowing what went stale

Every entry carries a hash of the English it was written against. Record it
beside your translation:

```json
{ "Gross revenue": { "message": "Bruttoumsatz", "sourceHash": "b2bed1f4bb34e221" } }
```

Then `pnpm i18n:spec --status=de` can tell you exactly which translations are
still valid and which are answering an English sentence nobody writes any more —
per string, rather than "something in this release changed". A plain string
without a hash still works; it is reported as *unverifiable* rather than assumed
current, because assuming is how a stale translation ships.


## Keys

A string's key is minted from its own words, normalized:

```
"Revenue by Region"  ─┐
                      ├─→  widget.revenue_by_region
"Revenue by region"  ─┘
```

Two consequences worth knowing. Regenerating a dashboard produces the **same**
keys, so its translations survive — which is not true if a model is asked to
invent keys and answers differently the second time. And casing variants become
one translation task instead of two: the first spec generated from the real
dashboard estate had five such pairs, each commissioned twice.

`locales/keys.json` records which key each string was given. It is what lets a
**rewording** keep its key — minting is a function of the words, so without the
registry an edit would move the key and orphan every translation instead of
marking them stale. Losing it is not fatal (keys re-mint identically from
unchanged text); losing it *and* rewording something is.

### What this cannot do

Identical English gets one key even when it means two things — "Order" the
purchase and "Order" the sort sequence are *Bestellung* and *Reihenfolge*. No
automatic scheme can tell those apart. The spec's `context` is where you would
notice; tell us and we will split the key by hand, which the registry supports.


## Required locales

`locales/policy.json` says which languages are a commitment:

```json
{
  "requiredLocales": ["en", "de-DE"],
  "optionalLocales": ["fr-FR", "ja-JP"],
  "minimumCoverage": 0.95
}
```

A required locale **blocks promotion to production** until it covers that share
of the strings in the blueprint being promoted. An optional one never blocks; it
is reported so the gap is visible without being an obstacle.

Coverage is measured against the strings in **that blueprint**, not the whole
catalogue. A dashboard using forty of a thousand product strings is ready in
German when those forty are, and gating it on the other 960 would block a
release on text the page never renders.

The threshold defaults to 95% rather than 100% deliberately. Demanding every
last string means one late-added tooltip blocks a release, and the predictable
response to that is to stop requiring locales at all — a gate people route
around protects nothing.

With no `policy.json`, nothing is gated.

```
GET /api/authoring/blueprints/:id/release-locales
```

answers the same question before anyone hits the block, per locale, naming the
strings still owed.

### What is deliberately not here

There is no per-locale approval state. A translation is approved when its pull
request is merged — reviewed by whoever reviews it, with the history git keeps
anyway. A status field duplicating "is it merged" would be a second answer to a
question that already has one, and the two would eventually disagree.


## Handing the work out and taking it back

```bash
pnpm i18n:package de-DE                       # write translation-package/de-DE/
pnpm i18n:package --import=de-DE returned.json  # validate, then install
```

The exported directory has the spec (context, locations, parameters,
constraints), the English source, a README, and a **starting file with every key
already present and blank** — filling in blanks means you cannot mistype a key
or omit one silently.

The import is the half with teeth. Everything else in this system validates
strings *we* wrote; a returned file is written elsewhere, in a tool we do not
control, and would otherwise be merged on trust. Three things are rejected
outright, because each breaks rendering for every reader of that language:

```
ERROR  malformed message: expected "}" at offset 37
ERROR  "{name}" is missing — the translation would render with a hole in it
ERROR  "{nombre}" is not a parameter of this message — it would render literally
ERROR  plural/select with no "other" arm
```

That last one is why review is not enough: a reviewer reading German sees a
correct German sentence. The missing arm is one German never uses, and the
failure happens in Polish.

Anything else is a warning for a person to weigh — a translation identical to
the English, one longer than its slot, a key the product has since dropped.

On import each translation is stamped with the source it answered, so
`pnpm i18n:spec --status=de-DE` can later say exactly which strings changed
rather than asking anyone to re-check everything.


## Terminology

`locales/glossary.json` fixes the words that must not drift:

```json
{ "terms": [
  { "source": "Revenue", "translations": { "de-DE": "Umsatz" } },
  { "source": "genUI", "doNotTranslate": true, "note": "product name" }
] }
```

Checked on import. "Umsatz" and "Erlös" are both correct German — but a product
that says both says two things where it used to say one, and the drift is
invisible in review because each string is right on its own.

Warnings, never errors: German declines nouns, so a checker stricter than the
language would be wrong more often than the translator.

## Machine drafts

```bash
pnpm i18n:draft de-DE            # fill the package file with suggestions
```

A blank file of 700 strings is a worse starting point than a draft to react to.
But **no machine translation ever reaches a reader**, and that is enforced by
shape rather than by anyone remembering:

- drafting writes **only** into `translation-package/`, and refuses by resolved
  path to write anywhere under `locales/`
- every suggestion is marked `"draft": true`, and a draft counts as
  **untranslated** — coverage, staleness, the promotion gate, all of it
- the importer **drops** drafts rather than installing them

So a package handed back without being reviewed installs nothing at all. Editing
a suggestion means deleting its `draft` flag, which is the act of taking
responsibility for it.
