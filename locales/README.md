# Locales

Every user-facing string in genUI, and the translations of them.

If you are translating, you need the first three sections. Everything after
**Commands** is for whoever maintains this.

## Layout

The **locale is the folder** and the **file name is the namespace**, constant
across languages:

```
locales/
  en/genui.json          the source: English, generated
  de-DE/genui.json       your translation — same name, same shape
  ja-JP/genui.json
  spec.json              the translation contract (generated)
  keys.json              which key each string was given
  glossary.json          terms that must not drift
  policy.json            which languages block a release
```

So translating is: copy `en/genui.json` into a folder named for your locale and
replace the values. Diffing your file against the source is a diff of two files
with one name, and a growing product can split into further namespaces
(`revenue-dashboard.json`) without renaming anything.

A resource may be a flat `{ key: text }` map, or the envelope with a version:

```json
{ "namespace": "genui", "locale": "de-DE", "version": "18",
  "messages": { "widget.gross_revenue": "Bruttoumsatz" } }
```

Both are read. The envelope is what carries a version and a spec marker.

## The contract

Each string has a **key** minted from its own words, and the English it falls
back to:

```jsonc
// spec.json — what to translate, and what you need to know about it
{
  "key": "widget.gross_revenue",
  "sourceMessage": "Gross revenue",
  "context": "Widget title — one line, limited width",
  "uiLocation": "Dashboard > Gross revenue > title",
  "constraints": { "maxLines": 1 },
  "sourceHash": "b2bed1f4bb34e221"
}
```

```jsonc
// de-DE/genui.json — yours
{ "widget.gross_revenue": "Bruttoumsatz" }
```

A key covers casing variants, so `"Revenue by Region"` and `"Revenue by region"`
are **one** translation task rather than two. Older catalogues keyed by the
English text still resolve, so nothing already shipped has to be rewritten.

**A missing translation is never a broken screen.** Anything you have not
translated renders its English, string by string. There is no such thing as a
half-broken page here — only a partly-English one.

## Shipping a new language

```bash
pnpm i18n:spec                # the contract (needs the real database)
pnpm i18n:package fr-FR       # translation-package/fr-FR/  — hand this over
# …translate…
pnpm i18n:package --import=fr-FR genui.fr-FR.json
```

The exported package holds the spec, the English source, a README for whoever
is translating, and a starting file with **every key present and blank** — so a
key cannot be mistyped or silently omitted.

The import is the gate, and the reason not to just copy a file into place. It
rejects anything that would break rendering for every reader of that language:

```
ERROR  malformed message: expected "}" at offset 37
ERROR  "{name}" is missing — the translation would render with a hole in it
ERROR  "{nombre}" is not a parameter of this message — it would render literally
ERROR  plural/select with no "other" arm
```

That last one is why review is not enough: a reviewer reading German sees a
correct German sentence. The missing arm is one German never uses, and the
failure happens in Polish.

Terminology drift, over-long strings and untouched English are **warnings** — a
person weighs those.

Committing the resulting file is the whole deployment. No client rebuild, no
migration, and no dashboard is regenerated: every stored artifact stays English
and is projected through your catalogue when it is read, which is why a
dashboard saved a year ago renders in a language added today.

Locale tags are BCP-47 (`de`, `pt-BR`, `zh-Hant`). Matching falls back by
truncating subtags, so a `de` folder also serves a browser asking for `de-AT`.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm i18n:extract` | Refresh `en/genui.json` from the SOURCE — safe to run anywhere |
| `pnpm i18n:extract-content` | Refresh it from the STORED dashboards — needs the real database |
| `… --include-drafts` | Include UNPUBLISHED dashboards. Without it only published ones are read |
| `… --hydrate` | Also collect table column headers and series labels (starts the tool server itself) |
| `pnpm i18n:spec` | Write `spec.json` + `keys.json` (needs the real database) |
| `pnpm i18n:spec --include-drafts --hydrate` | The same two flags, and usually what you want |
| `pnpm i18n:spec --diff` | What changed since the last spec, classified semantic / non-semantic |
| `pnpm i18n:spec --status=de-DE` | What a locale still owes: current / stale / missing / orphaned |
| `pnpm i18n:package <locale>` | Write the package to hand to a translator |
| `pnpm i18n:package --import=<locale> <file>` | Validate a returned file, then install it |
| `pnpm i18n:draft <locale>` | Fill the package with machine suggestions to react to |
| `pnpm i18n:check` | CI gate — fail if a source string is missing, or a message is malformed |
| `pnpm i18n:status` | Per-locale coverage, and translations for text no longer in the product |
| `pnpm i18n:pseudo` | Write `en-XA/genui.json`, a readable but obviously-not-English pseudo-locale |

`en/genui.json` is generated and is the UNION of the two extract passes. Never
edit it by hand — change the `t("…")` call in the source, or the dashboard, and
re-extract. Neither pass deletes the other's keys, which is also why
`i18n:check` only asserts that source strings are PRESENT: CI has no dashboards
and must not judge their keys.

## What actually gets scanned

Two flags decide whether your strings are found at all, and without them the
commands succeed having read almost nothing.

**Unpublished dashboards are skipped.** The default is published dashboards and
production blueprints — you translate what ships. If everything you have is a
draft, you will see:

```
Scanned 0 dashboard(s), 4 blueprint(s)
No PUBLISHED dashboards. Pass --include-drafts to include unpublished ones.
```

**Column headers need `--hydrate`.** A table's column headers and a chart's
series labels are not in the stored dashboard at all. The layout names the
*widget*; the measure names come back from the tool when the page is rendered,
and are never saved. So reaching them means calling the tools:

```bash
pnpm i18n:extract-content --include-drafts --hydrate
pnpm i18n:spec           --include-drafts --hydrate
```

No separate server needed. The command starts the domain tool server itself if
nothing is serving, and uses the one you already have if `pnpm dev` is running —
which it leaves alone afterwards. Requiring a second terminal to run an
extraction was a bad trade, and forgetting it produced a run that reported
hydrating everything while collecting nothing.

If the tools are genuinely unreachable it says so and skips, rather than making
109 calls that cannot work:

```
! the domain tools are unreachable — skipping hydration, so no column headers
  or series labels will be collected.
```

## Placeholders

Values are [ICU MessageFormat](https://unicode-org.github.io/icu/userguide/format_parse/messages/).
Reorder placeholders freely — that is the point of naming them — but keep the
same set, and keep the plural/select structure intact.

```jsonc
{
  // Simple substitution: reorder as the language needs.
  "chrome.access_regions": "Nur Zugriff auf: {regions}",

  // Plurals: use YOUR language's categories, not English's. Polish needs
  // one/few/many/other; Japanese needs only other. `#` is the number.
  "table.row_count":
    "{count, plural, one {# wiersz} few {# wiersze} many {# wierszy} other {# wiersza}}",

  // Literal braces are escaped with apostrophes: '{' and '}'.
  "chrome.token_hint": "'{' als Token verwenden"
}
```

Numbers and dates format themselves for the target locale (`{n, number}`,
`{d, date, medium}`) — `12,000` becomes `12.000` in German with no work from you.

A malformed message never blanks a screen: it falls back to the English source,
and both `pnpm i18n:check` and the import catch it before it ships.

## Testing without translations

```bash
pnpm i18n:pseudo          # writes en-XA/genui.json
# then open the app with ?locale=en-XA
```

The pseudo-locale accents every letter and pads each string ~35% longer, so it
surfaces both **untranslated strings** (they stay plain English) and **layouts
that only fit English**. Generated, not committed.

Presentation needs no translation at all: `?locale=fr-FR` gives French number
and date formatting immediately, because that comes from `Intl` rather than
from a catalogue.

## Two kinds of text, one file

**Chrome** is the copy in our source, extracted from `t("…")` calls.

**Content** is a dashboard's own words: its title, its widget titles, its notes
and the measure names on its charts and tables. A model writes those at
generation time, per dashboard, so they cannot be found by reading the source.
They are read out of the stored dashboards instead.

Except the measure names — column headers and series labels are not stored
anywhere. They arrive with the data at render time, which is why collecting them
takes `--hydrate` and a running backend (see **What actually gets scanned**).

Both land in the same `en/genui.json`, so a phrase the two share ("Revenue",
"Region") is one entry, translated once, applying to both.

```bash
pnpm i18n:extract          # the source; run it anywhere
pnpm i18n:extract-content  # the stored dashboards; run it against real data
```

Deliberately separate commands. Run the second against the real database only:
on a developer's machine it would sweep up whatever test dashboards happen to be
in the local one, and those strings would reach you as product copy to
translate.

### No model is involved in rendering

Rendering is a lookup: your file, or the English source. Nothing is machine
translated on the way to a reader, so a dashboard's words are English until you
have returned a file for them — and then they are exactly what you wrote. No
per-view cost, no drift, nothing that changes behind your back.

(There is a `i18n:draft` command that suggests translations, but it can only
write into a handoff package, never into this directory. See **Machine drafts**.)

### What is never translated

Data is not text. Table cells, a bar chart's categories, product and customer
names, and the options in a dropdown pass through byte-for-byte in every
language — translating them would corrupt the data or submit the wrong value to
a backend. Column headers and series names DO translate: they are names, not
data.

Currency is data too. `USD` stays `USD` for a German reader; what changes is the
grouping and the symbol's position. Converting a currency is a business decision
with a rate and a date attached, and it belongs to whichever tool produced the
number.

Nothing about a dashboard is rewritten in storage. Each language is a view of
the same English artifact.

## Picking a locale at runtime

| Surface | How the locale is chosen |
| --- | --- |
| Web / authoring | `?locale=` → saved picker choice → `navigator.languages` → `en` |
| Published & embedded pages | `?locale=` → the visitor's browser |
| HTTP API errors | `?locale=` → `Accept-Language` |
| MCP-embedded dashboards | `GENUI_MCP_LOCALE` (no per-caller signal exists) |
| Slack bot | `GENUI_SLACK_LOCALE` (workspace-level) |
| TUI / terminal renderer | `GENUI_LOCALE` → `LC_ALL` / `LC_MESSAGES` / `LANG` |

The language picker is always shown, including when English is the only option —
a disabled control saying "English" tells you the product has languages and
which one you are in, and the header does not change shape when a locale lands.

A locale is offerable as soon as it has a folder here. To offer one BEFORE it is
translated, list it in `GENUI_LOCALES` (comma-separated); everything renders
English until the file lands, which it can do without a restart. The server says
what it is offering at boot:

```
[genui] locales: en, de-DE, fr-FR
```

Set `GENUI_LOCALES_DIR` to serve catalogues from somewhere other than this
directory.

**Direction follows the language actually rendered.** An RTL locale mirrors the
layout once it has a catalogue — mirroring a page whose every word is English
would read worse than not mirroring. Charts deliberately do not mirror: a time
axis reads left-to-right in data visualisation across languages, and flipping
one would make a rising trend descend.

## The Specification

`en/genui.json` is the strings. `spec.json` is everything else needed to
translate them well, generated from the same dashboards: `context` (what kind of
string it is), `uiLocation` (where to find it on screen), `constraints` (how much
room there is), and `parameters` — the names your translation must keep, because
one dropped leaves a hole in a sentence and one invented renders literally.

### sourceHash, and knowing what went stale

Every entry carries a hash of the English it was written against, and the import
records it beside your translation:

```json
{ "widget.gross_revenue": { "message": "Bruttoumsatz", "sourceHash": "b2bed1f4bb34e221" } }
```

Then `pnpm i18n:spec --status=de-DE` says exactly which translations are still
valid and which answer an English sentence nobody writes any more — per string,
rather than "something in this release changed". A plain string without a hash
still works; it is reported as *unverifiable* rather than assumed current,
because assuming is how a stale translation ships.

## Keys

A key is minted from the string's own words, normalized:

```
"Revenue by Region"  ─┐
                      ├─→  widget.revenue_by_region
"Revenue by region"  ─┘
```

Two consequences. Regenerating a dashboard produces the **same** keys, so its
translations survive — which is not true if a model is asked to invent keys and
answers differently the second time. And casing variants become one translation
task instead of two: the first spec generated from the real dashboard estate had
five such pairs, each commissioned twice.

`keys.json` records which key each string was given. It is what lets a
**rewording** keep its key — minting is a function of the words, so without the
registry an edit would move the key and orphan every translation instead of
marking them stale.

### What this cannot do

Identical English gets one key even when it means two things — "Order" the
purchase and "Order" the sort sequence are *Bestellung* and *Reihenfolge*. No
automatic scheme can tell those apart. The spec's `context` is where you would
notice; tell us and we will split the key by hand, which the registry supports.

## Required locales

`policy.json` says which languages are a commitment:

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
response is to stop requiring locales at all — a gate people route around
protects nothing.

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

## Terminology

`glossary.json` fixes the words that must not drift:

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
