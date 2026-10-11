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

Everything above concerns CHROME — strings in our source, found by reading `t("…")`
calls. A generated dashboard's own words (titles, notes, measure names) are written
by a model at runtime and cannot be found that way, so `pnpm i18n:extract-content`
reads them out of the stored dashboards and merges them into the same `en.json`.

Rendering them is then the same lookup as chrome, applied server-side:

```ts
// a dashboard's own text is localized when its Blueprint is compiled for the locale
const results = localizeHydration(await svc.hydrate(body, userId), locale);
```

Three things about that are load-bearing:

- **It is a projection, never a write.** The stored dashboard and the
  content-addressed blueprint are untouched, so `versionHash` is identical in every
  language and a blueprint saved before the feature existed renders translated with
  no migration. Every locale is a view of one English artifact.
- **Nothing is machine translated.** The lookup is the locale file or the English
  source, and it does no I/O — which is why these functions are synchronous. A
  dashboard reads English until a file exists for it, and then reads exactly what
  the translators wrote.
- **The write paths need it too.** A generate, a refine, a remap and a layout patch
  RETURN the artifact they just produced and the client renders from that response,
  so `localizeGenerated` covers a whole response body in one lookup. There is an
  integration guard for this (`test/localization.itest.ts`) because it is precisely
  the thing a new route forgets.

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
