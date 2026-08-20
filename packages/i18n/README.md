# @genui/i18n

The localization runtime. Dependency-free and isomorphic — the same package serves
the browser bundle, the node server and the Ink TUI.

For the translation-team-facing contract (what `en.json` is, how a new language
ships), see [`locales/README.md`](../../locales/README.md).

## Adding a translatable string

```ts
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";

@customElement("my-thing")
export class MyThing extends LitElement {
  constructor() {
    super();
    localized(this); // re-render when the locale changes
  }

  render() {
    return html`<button title=${t("Delete")}>${t("Save")}</button>`;
  }
}
```

Then `pnpm i18n:extract`.

`localized(this)` is what makes the component follow a locale switch; without it the
text stays in whatever language it first rendered in. `scripts/i18n-wire.py` adds the
import and the constructor for you.

### The first argument must be a literal

The extractor reads the source, not the runtime. `t(label)` extracts nothing and can
never be translated:

```ts
t(`Hi ${name}`);            // ✗ one key per user; not extractable
t("Hi {name}", { name });   // ✓
```

`pnpm i18n:extract` lists every non-literal call it finds.

### Text produced in one place and rendered in another

A progress stage pushed over SSE has no viewer locale at the point it is written, so
mark it for extraction and translate it where it is displayed:

```ts
// server — no request, no locale
import { msg } from "@genui/i18n";
return msg("Composing layout");

// client — has the viewer's locale
<div>${t(stage)}</div>
```

`msg()` returns its argument unchanged; it exists so the key reaches the catalogue.
The same applies to durable data — a checkpoint label is stored in English and
translated on display, because it is read back by collaborators in other languages.

## Generated dashboard content

Everything above concerns CHROME — strings in our source, extracted into a
catalogue. A generated dashboard's own words (titles, notes, measure names) are
written by a model at runtime and have no catalogue, so they take a different path:
`apps/server/app/services/translate.ts` projects them at READ time.

```ts
const layout = await localizeLayout(head.layout, locale);
const results = await localizeHydration(await svc.hydrate(body, userId), locale);
```

Three things about that are load-bearing:

- **It is a projection, never a write.** The stored dashboard and the
  content-addressed blueprint are untouched, so `versionHash` is identical in every
  language and a blueprint saved before the feature existed renders translated with
  no migration. Every locale is a view of one English artifact.
- **The human catalogue outranks the machine.** The lookup is
  `locales/<tag>.json` → the `app.translations` cache → English. Because both are
  keyed by the English text, a term the translation team rules on governs generated
  content for free.
- **It never fails a read.** No model, a refusal, malformed output, a database blip —
  every path returns what it has and the projection passes the rest through as
  English.

Resolution is lazy, and **publishing warms it**: `services/prewarm.ts` translates
what a first viewer would read into the supported locales in the background, on
publish, promote and rollback. It is fire-and-forget and serialised — a bulk
republish cannot storm the model, and a dropped warm is harmless because the lazy
path still covers that page. `GENUI_PREWARM_LOCALES` narrows or disables it.

Without a live model (`GENUI_LLM_OFFLINE=1`, which is what CI runs) the offline
provider serves `llm.translate` too, tagging each string with the target locale.
That is not a translation — it is what makes the whole content path exercisable in
dev and in CI rather than only against a real key.

What may be rewritten is defined once, in `@genui/shared`'s `translatable.ts`.
Collection and application run the SAME traversal with different visitors, so a
field that is sent for translation is necessarily a field that gets rewritten.

Data is not text: table cells, a bar chart's categories and any `options` a viewer
submits back all pass through verbatim. Column headers and series labels are names,
and do translate. Adding a field means adding it to that traversal — nowhere else.

## Entry points

| Import | Use it in |
| --- | --- |
| `@genui/i18n` | Anywhere. `formatMessage`, `msg`, `negotiateLocale`, the `I18n` class |
| `@genui/i18n/browser` | Browser clients. The singleton `t`, `initLocale`, `setLocale` |
| `@genui/i18n/lit` | Lit components. `localized(host)` |
| `@genui/i18n/node` | Server and CLIs. `createServerI18n`, `createCliI18n` |

## One locale, or many?

This distinction is the reason the package is split the way it is.

**A browser tab, a TUI process** has exactly one locale for its lifetime, so a module
singleton is correct — that is what `@genui/i18n/browser` and `createCliI18n` are.

**An HTTP server** serves every locale at once. A singleton there would leak one
request's language into another's response, so `createServerI18n` has no ambient
locale at all: you resolve one per request and use it for that response only.

```ts
const { t } = serverI18n.forRequest(req.headers, url.searchParams.get("locale"));
```

Library code in `@genui/shared` is used from both worlds, so it never reaches for an
ambient translator — it takes a `Translate` parameter and defaults to English.

## Message syntax

An ICU MessageFormat subset: `{name}`, `{n, number}`, `{d, date, medium}`,
`{n, plural, …}`, `{n, selectordinal, …}`, `{kind, select, …}`. Plural categories
come from `Intl.PluralRules`, so a translation may use categories English does not
have (Polish `few`/`many`).

Formatting never throws. A malformed message falls back to rendering the raw text and
reports through `onIssue` — a translator's typo must look wrong, not blank a screen.

Prefer `formatList` over `items.join(", ")` and `formatRelative` over a hand-built
"3m ago": both hard-code English punctuation and wording otherwise.
