# GenUI — Generative UI Platform

Natural-language intent → LLM-composed dashboards over MCP tools → compiled
deterministic blueprints (LLM-free reloads) → refine, share, fork.

Built on the [loom](../loom) framework and the [loom-ui](../loom-ui) experience
runtime (both unpublished; consumed via pnpm `link:` from sibling checkouts). A
dashboard or an authored blueprint is a sealed loom-ui **Experience**; genUI has
no private view model of its own (the legacy layout/manifest model, `gx-*`
elements, `@genui/ui-sdk`, `widgets-lit` and `renderer-terminal` were removed in
6.3 and are held gone by fitness tests, see "Fitness guards" below). loom is
pinned through loom-ui's own `LOOM_REF`; do not pin it separately.

`../loom-ui` must be checked out at the commit `LOOM_UI_REF` in
`.github/workflows/ci.yml`, installed and built (`pnpm install && pnpm build`
there), and `../loom` at loom-ui's own `LOOM_REF`. genUI links loom-ui's BUILT
dist through `pnpm.overrides`; editing loom-ui means rebuilding it before genUI
sees the change.

## Stack

- **Runtime**: loom durable workflows (Postgres event log), MCP tools, QuickJS
  sandbox for reshaping scripts
- **LLM**: live Gemini (`gemini-2.5-flash` by default) via loom's GeminiProvider
- **Databases**: local Postgres 17 — `genui_loom` (durable log + app tables),
  `genui_domain` (seeded sales + inventory demo data)
- **Frontend**: Lit + Vite; the loom-ui renderers (`@loom-ui/renderer-lit`,
  `@loom-ui/renderer-terminal`) draw the compiled Blueprint, and `@genui/client`
  (HTTP client, signals, the loom-ui hydration facade) feeds them with
  priority-batched hydration. Per-widget hydration state is a slice of one loom
  projection, so one widget's data resolving re-renders only that widget, shared
  identically by the web canvas and the terminal surface.
- **Surfaces**: the Lit web app, the authoring app (`apps/authoring`), and a live
  **terminal studio** (`apps/tui`, `genui-tui`) on the same `@genui/client`.
  Each widget's block re-renders independently as its data resolves. For live server push (SSE),
  Node needs a global `EventSource`: run with `--experimental-eventsource` (e.g.
  `pnpm --filter @genui/tui start`). Without it the client degrades gracefully to a
  one-shot render.

## Getting started

```bash
cp .env.example .env      # then set GEMINI_API_KEY
pnpm install
pnpm dev                  # server :8787, web :5173
```

### Running the built apps (production)

`pnpm build` (= `pnpm -r build`, also what CI runs) builds both browser apps, so one process serves
everything on `GENUI_HTTP_PORT`:

| URL | Serves |
|---|---|
| `/api/*`, `/locales/*` | the API and locale catalogues |
| `/authoring/` | the authoring app (`apps/authoring/dist`); its published, login-free pages are `/authoring/a/:token` |
| anything else | the studio (`apps/web/dist`) |

```bash
pnpm build                                  # or: pnpm --filter @genui/authoring build
pnpm --filter @genui/server start           # http://localhost:8787/authoring/
```

The authoring app is built with vite `base: "/authoring/"`; its API and locale calls stay absolute
(`/api`, `/locales`) and so are same-origin with no proxy. `index.html`/`public.html` are `no-cache`,
hashed files under `assets/` are `immutable`, and an app route under the prefix falls back to the
shell (a missing file with an extension is a 404). If `apps/authoring/dist` is missing the server logs
one warning at boot, answers `/authoring/` with a 404 page, and keeps running. In dev,
`pnpm dev:authoring` serves it at `http://localhost:5174/authoring/`.

### Database

Two options — pick one and set `DATABASE_URL_LOOM` / `DATABASE_URL_DOMAIN` in
`.env` to match:

- **Dedicated local cluster (default in `.env`, port 5433)** — a Postgres
  instance under your own account, no superuser password, doesn't touch a
  system install:
  ```bash
  pnpm db:local:start     # init + start ~/.genui/pgdata on :5433 (re-run each session)
  pnpm db:setup           # create genui role + databases + seed
  # …later: pnpm db:local:stop
  ```
- **System Postgres (port 5432)** — point the `DATABASE_URL_*` at :5432, then:
  ```bash
  pnpm db:setup           # prompts for the postgres superuser password once
  ```

Demo users: **Alice** (all regions) and **Bob** (EMEA only) — used to
demonstrate RBAC-aware live blueprint sharing.

## Two workflows

**Flow 1 — Customer self-service.** Natural-language prompt → generated
dashboard → refine (prompt + visual editor) → LLM-free reload → live/snapshot
sharing (RBAC-aware) → fork & remix → proactive MCP tool discovery →
schema-drift auto-repair.

**Flow 2 — Developer authoring platform.**
- **PRD-to-UI**: paste/drop a requirements doc; the agent grounds the dashboard
  in it plus UX principles.
- **Draft → Publish** lifecycle with a published-version pointer and
  "unpublished edits" tracking.
- **Multiplayer drafts**: secure share links with dual-mode access — reviewers
  get Live Preview, co-authors get an Editor (guest studio via `?share=` token).
- **No-code data remapping**: repoint a widget to a different MCP tool from its
  ⚙ → Data source; the agent writes & sandbox-validates the reshape.
- **Schema-driven pin-comments**: keyed to the component, so they follow the
  widget when the layout changes.
- **Native A/B testing**: two checkpoints as variants A/B, sticky bucketing,
  conversion results with lift; a live serve view at `#/x/:id`.
- **Legacy code generation**: compile a blueprint to a self-contained HTML file
  or a React+TS component tree (data snapshot embedded), packaged as a
  changelist routed to an owning team (`#/changelists`).

## Workspace

| Package | Purpose |
|---|---|
| `apps/server` | The loom app: flows, MCP domain server, HTTP + SSE API |
| `apps/web` | Lit + Vite frontend (imports one loom pkg, `@loom/projection-runtime`, transitively via the client's reactive signals; vite interops its CJS) |
| `packages/shared` | Public UI schema contract (opaque-handle boundary) |
| `packages/client` | `@genui/client`: the HTTP client, signals, the loom-ui hydration facade over `/api/hydrate`, the display projection and the shared locale picker (`@genui/client/locale-picker`) |

## Embedding pages into an external app

Author a page in the console (`/console`), group it under an application, and
**Publish** it to get a stable public link. The page renders the live blueprint
(deterministic manifest + opaque-handle hydration — no login, no LLM at view time).
Link it into your app's navigation two ways:

```html
<!-- 1. iframe the public URL -->
<iframe src="https://genui.host/p/<token>"></iframe>

<!-- 2. or mount the distributable web component (renders inline) -->
<script src="https://genui.host/genui-page.js"></script>
<genui-page token="<token>" base-url="https://genui.host"></genui-page>
```

`GET /api/public/apps/<slug>/nav` returns the application's navigation manifest
(published pages + their tokens) so you can build your own menu.

### Per-viewer scoping (SSO)

By default a published page hydrates under the **publisher's** RBAC scope — every
viewer sees the same data. To scope each end-user to **their own** data, enable
per-viewer auth on the application (console → *Viewer access*: set a signing
secret + "Require a per-viewer token"). Your app's **backend** then mints a
short-lived token per end-user and passes it to the embed:

```html
<genui-page token="<token>" base-url="https://genui.host"
            viewer-token="<viewer-token>"></genui-page>
<!-- iframe embeds send it as the X-Viewer-Token header on the hydrate request. -->
```

The token is `base64url(payload).base64url(HMAC_SHA256(payload, secret))` — the
same recipe as genUI's own auth token. Sign it **server-side** (never ship the
secret to the browser):

```js
import { createHmac } from "node:crypto";
const payload = { sub: userId, regions: ["EMEA"], aud: applicationId,
                  exp: Math.floor(Date.now() / 1000) + 300 };            // ≤ short-lived
const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
const sig  = createHmac("sha256", SECRET).update(body).digest("base64url");
const viewerToken = `${body}.${sig}`;
```

genUI verifies the signature, expiry, and `aud`, then intersects `regions` with
the known set (a token can never widen scope) and hydrates under that viewer.
Missing/invalid tokens are rejected (401). Applications that don't enable
per-viewer auth keep the publisher-scoped behavior.

## Filters, captured at generation

Generating a dashboard also captures **every dimension it can be re-scoped by**,
read from the input schemas of the tools its widgets bind to — not from anything
the model claims. The catalogue lands on the public layout as `layout.filters`:

- **`dashboard`** — parameters two or more widgets accept, so setting one re-scopes
  the page coherently (plus `timeRange`, always page-level).
- **`byComponent`** — every filter each individual widget accepts.

Each entry carries its value domain (enum options unioned across widgets), whether
it is required, whether it takes a list, and the literal generation baked, if any.
Parameter *names* are public — a viewer has to pick one — while which tool is called
and how stays in the private manifest.

The captured set is the tool's whole surface, not just what the plan wired up, so a
dashboard can be filtered by a dimension the composer never touched:

```jsonc
// POST /api/hydrate  → applies to exactly the widgets that accept `region`
{ "dashboardId": "…", "requests": [...], "params": { "region": "EMEA" } }
```

Hydration enforces this per node against the schema captured at compose time
(`PlanStep.filterable`, pinned by the same `expectedSchemaHash`), so a filter
can never send a tool an argument it does not accept.

### The controls a viewer actually sees

The catalogue renders itself. Every surface built on `<canvas-grid>` — the studio,
a share link, the published `<genui-page>` embed — draws:

- a **page-level filter bar** above the grid for `filters.dashboard`, and
- a **per-widget menu** (the ▽ in a widget's title bar) for the dimensions only
  that widget accepts.

Each spec becomes the same `FormField` the wizard and form widgets use, so an
enum with a value domain is a `<select>` (with a blank "clear" choice unless the
tool requires the parameter), a list is a multiselect, a boolean is a checkbox.
Applying one re-hydrates in place — no LLM, no checkpoint, no navigation. A
widget's own filter rides on that widget's request entry alone, so it re-fetches
one widget and cannot leak to a sibling that declares the same parameter name:

```jsonc
// POST /api/hydrate  → `region` re-scopes the page; `low_stock_only` only OPQ_004
{
  "params": { "region": "EMEA" },
  "requests": [
    { "componentId": "sales_trend",     "opaqueHandle": "OPQ_001" },
    { "componentId": "low_stock_items", "opaqueHandle": "OPQ_004",
      "params": { "low_stock_only": false } }
  ]
}
```

The studio keeps its own top-bar time picker, so the bar omits the window control
there; a share or embed, which has no picker of its own, renders it in the bar. A
dashboard whose composer authored its own `controls` widget keeps that panel and
the derived bar stays out of the way — two panels would fight over one `params` map.

## In Slack: a sentence in, a dashboard back

The Slack bot is genUI with chat as its front end. Describe what you want to see
and it builds, publishes and renders the dashboard **in the channel**; reply in
that thread to change it.

```
you   @genui revenue by region for the last 90 days
bot   Building your dashboard… (20–60s)
bot   ▸ Regional Revenue Performance
      Total Revenue   11.4M USD
      Revenue by Region   North America ██████████████ 4.5M …
      Daily Revenue Trend   ▄▇▁▆▄▅▄▂▄▂▆▆▁▄▃▄█▂  47.3k USD ▼68%
      [ Open live dashboard ]
you   ↳ add a table of top products      (in the thread)
bot   ↳ Updated in 9s — …
```

Also: `list` (published dashboards), `open <name>`, `help`.

**Slack draws the charts.** Widgets map onto Block Kit's own
`data_visualization` (line/bar) and `table` blocks, so they are interactive,
themed to each reader's Slack, legible on a phone, and the numbers stay
selectable and searchable.

Slack's limits shape the rest: **two chart blocks per message**, 20 points per
series, every series needing a value at every category. A 90-day series is
resampled onto a shared 20-column axis (averaged, so the trend keeps its shape),
and any chart beyond the second rides along as one image.

Three renderings, best-first, degrading per-widget where it can and
whole-message when it must:

| | what it is | when |
|---|---|---|
| **native** | Slack's `data_visualization` + `table` blocks | default |
| **image** | genUI's own SVG (`packages/shared/src/chart-svg.ts`), rasterised with resvg — no headless browser | for widgets past Slack's chart limit, or if a workspace rejects the new blocks |
| **text** | unicode bars, sparklines, fixed-width tables | if there is no font to render with, or an upload fails |

The message always carries the numbers in its `alt_text` and notification text,
so a screen reader, a phone preview and Slack search get content rather than "an
image" — and a rejected rendering costs a retry, never the answer.

Setup — create a Slack app, enable **Socket Mode**, add the bot scopes
`app_mentions:read`, `chat:write`, `files:write`, `im:history`, `im:read`,
subscribe to the `app_mention` and `message.im` events, then:

```bash
SLACK_BOT_TOKEN=xoxb-…            # OAuth & Permissions → Bot User OAuth Token
SLACK_APP_TOKEN=xapp-…            # Basic Information → App-Level Token (connections:write)
GENUI_SLACK_PRINCIPAL=alice       # the genUI user the bot builds as
GENUI_PUBLIC_ORIGIN=https://…     # optional: enables the "Open live dashboard" button
```

Socket Mode means **no public ingress** — no tunnel, no request-signature
verification, nothing to expose. The bot stays off unless both tokens are set.

To iterate on the message design without a workspace, print the blocks and open
them in Slack's own renderer:

```bash
node apps/server/bin/slack-preview.mjs <dashboard-public-token>
# → writes the PNG the bot would post, and a Block Kit Builder link for the
#   text fallback
```

## Serving dashboards into an AI chat (MCP Apps)

genUI is also an **MCP server with an MCP Apps UI** (SEP-1865,
`io.modelcontextprotocol/ui`), so any host that implements the extension — Claude,
VS Code Copilot, Goose — can open a published dashboard and render it *inline in
the conversation*, live data and all. It runs alongside the API (default port
`8789`; `GENUI_MCP_APPS_PORT=0` disables it).

| Tool | Who calls it | What it does |
|---|---|---|
| `genui_list_dashboards` | model | published dashboards + their public tokens |
| `genui_open_dashboard` | model | renders a dashboard from its token |
| `genui_dashboard_data` | the rendered view | re-reads data (the refresh button) |
| `genui_generate_dashboard` | model | generates a NEW dashboard from a prompt, publishes it, renders it |

What crosses the boundary is exactly what a public page shows: **published**
artifacts only, hydrated under the publisher, carrying data and no provider spec.
The UI itself is ONE static, content-pinned `ui://genui/dashboard-host` template
(loom ADR 0072's discipline) — genUI never generates markup per dashboard, so the
rendered page is a pure function of (pinned template, payload).

```bash
# .env — the principal listings/generation run as, plus a bearer token
GENUI_MCP_APPS_PRINCIPAL=alice
GENUI_MCP_APPS_TOKEN=<a long random string>
```

Point Claude Desktop at it with the stdio bridge (`claude_desktop_config.json`):

```json
{ "mcpServers": { "genui": {
  "command": "node",
  "args": ["/abs/path/to/genUI/apps/server/bin/mcp-stdio.mjs"],
  "env": { "GENUI_MCP_APPS_URL": "http://localhost:8789",
           "GENUI_MCP_APPS_TOKEN": "<same token>" } } } }
```

Then ask Claude: *"list my genUI dashboards"* → *"open the sales board"*.

### As a remote connector (tunnelled)

A hosted client (claude.ai) takes a URL and OAuth, and nothing in between — it
cannot send an `Authorization` header. So the token may ride in the **path**
instead, the same unguessable-capability shape as a published page:

```
https://<tunnel-host>/t/<GENUI_MCP_APPS_TOKEN>          # the connector URL
https://<tunnel-host>/t/<GENUI_MCP_APPS_TOKEN>/app      # the app channel
```

A URL is likelier to be logged or shoulder-surfed than a header, so prefer the
header wherever the host allows one, and treat a tunnelled port as public: it is
reachable by anyone who learns the URL, and the token is all that stands in the
way. `/.well-known/*` answers 404 (no OAuth here), which is what lets the host
connect unauthenticated rather than stalling on discovery.

To develop the template without a host in the loop, run the dev host — a minimal
MCP Apps host that mounts the real `ui://` resource in a sandboxed iframe:

```bash
node apps/server/bin/mcp-app-preview.mjs <public-token>   # → http://localhost:8790
```

## Operating

Three loom front doors, all resolving their stores from `apps/server/app/config.ts`
(run from `apps/server`; the loom database must be reachable):

```bash
pnpm loom:doctor                 # pre-flight: flow graph, verify, timers, wake ownership, keys
pnpm loom:census                 # what is in flight, by age — and whether anything owns it
pnpm loom:recover                # dry run: what a recovery pass WOULD re-drive
pnpm loom:recover -- --apply     # re-drive executions whose lease expired
```

**Two-person rule.** An approval needs a second pair of eyes: creating one with no approver
other than its creator is refused (422), the creator's own vote is refused with the same 404 a
non-approver gets, and only a listed approver can vote or reject. Single-user and dev installs
can restore the old behaviour (empty `approvers` means any signed-in user; self-votes count) with
`GENUI_ALLOW_SELF_APPROVAL=1`, read once at boot and logged as a warning when on.

`doctor` is the CI gate: every check that reads the composition runs against the
real one, so a skipped check means an input genuinely is not wired, not that the
config was never loaded. Two are skipped by design (no agent memory store, no
encrypting store), which is what "2 could not run" means. Verify carries no
coverage advisory: every flow's runner body is analysed, including the two pure
ones (`apply-authoring-operation`, `presubmit`, whose runners never touch `ctx`),
which loom's compiler reported as "no runner-body analysis" until loom #573 kept
an empty reach for a runner it read. Its one warn is `tool-watch`'s `read`
effect class over an effect that declares no class. What the reach analysis
cannot follow, `capabilities/grants.test.ts` covers by import closure instead.

Durable timer wakes are **lease-owned**: a replica claims an execution before
resuming it, so under `GENUI_CLUSTER=1` a wake runs once rather than on every
replica polling the timer store, and a wake whose replica died leaves an expired
lease behind as evidence. That evidence is what `recover` acts on. It does not
reach a run nothing ever leased — an HTTP-started generation whose server died
mid-run (loom does not yet lease whole runs, loom #408).

Those runs are handled by genUI's own **orphan sweep** at boot: every execution
is consumed by the request that started it, so a run the previous process left
`running` has nobody left to read its result, and re-driving it would only spend
model quota. The sweep **cancels** it instead — durable, audited with a reason,
fenced so a zombie cannot write — and the census stops counting it. On a single
node the rule is exact (newest event predates this boot); under `GENUI_CLUSTER=1`
it is a staleness threshold (`GENUI_ORPHAN_STALE_MS`, default 15 min) applied at
boot and every `GENUI_ORPHAN_SWEEP_MS` (default 10 min). `GENUI_ORPHAN_SWEEP=0`
turns it off. The scan folds every execution in the log, so its cost grows until
retention is wired.

### The legacy drop (history, 6.3 X1 / F5) and the pre-6.3 boot guard

The pre-6.2 world (the table `app.blueprint_versions` and the columns `app.checkpoints.public_layout` /
`private_manifest`) was removed from the shared local database `genui_loom` by a one-time, irreversible
migration on **2026-10-12**, and the migration code was then deleted (F5): the rehash and dashboard
conversions, the drop and its CLI, the `migrate:status` readiness tooling, the signed waivers and the
vendored `Legacy*` model are gone from the tree. Nothing reads or writes the old shapes any more, and a
fresh baseline never had them.

What remains, and why:

- **The post-drop baseline** (`store/migrate.ts`, `scripts/app-tables.sql`), including the `v_` CHECK
  constraints (`store/newHashChecks.ts`): a version pointer can only ever be `sha256:<64 hex>`.
- **`app.legacy_archive` and `app.drop_state`**: read-only history the drop left in `genui_loom` (0 archived rows;
  the freshness nonce). No code creates or reads them, a fresh baseline does not have them, and the test
  harness (`resetAppTables`) never truncates them or `app.schema_migrations` (which holds the drop's record).
- **The pre-6.3 boot guard** (`store/legacyGuard.ts`, run FIRST in `app/main.ts`, before any schema migration):
  a database that still holds `app.blueprint_versions` or the two checkpoint columns (an old restored dump, an
  estate that never ran the drop) is refused, exit 1, nothing changed: *"this server cannot open a pre-6.3
  database; restore it with a 6.3-era release and run the drop first"*. Proved at process level by
  `test/legacy-guard.itest.ts`.
  The legacy boot guard is the single gate: the per-route authoring readiness check (`authoringReady`) was deleted.

**Where the backups live** (on the maintainer's machine only; neither is committed): the JSON export at
`~/genui-legacy-export-2026-10-12/` (`MANIFEST.json`, two empty `.jsonl` files: the estate held no legacy rows) and
the custom-format dump at `~/genui-legacy-pgdump-2026-10-12.dump` (taken right after the export, so it holds the
export's nonce). To go back: restore the dump into a NEW database and deploy the 6.2 release (6.3 has no code that
re-ingests the legacy data). The full runbook and the drop's design are in this repo's history
(`git log -- apps/server/app/store/migrations`).

## Fitness guards (post-6.3)

Plain vitest files in the ordinary `pnpm test` (no extra CI job), plus one e2e spec and one lint
rule. Each ships a negative case proving it fires. Where they live:

| Guard | What it holds | Where |
|---|---|---|
| G-A | no declaration of the legacy model (`Blueprint`, `LayoutNode`, `PublicLayout*`, `*ExecutionManifest`, `Legacy*`...) anywhere; `store/migrations/` does not exist | `apps/server/app/experience/noLegacyWorld.test.ts` |
| G-B | `packages/{ui-sdk,widgets-lit,renderer-terminal}` absent, no dependency, no lockfile entry | same |
| G-C / G-D | no `gx-*` element defined or drawn; no e2e spec selects one (`--gx-*` tokens and `data-gx-*` are the theming contract and stay legal) | same |
| G-F / G-F2 | no import of a deleted package or deleted shared symbol; nothing imports the deleted `store/migrations/**`; the boot guard runs before the schema migrations | same; Biome `nursery/noRestrictedImports` (`biome.json`) duplicates the package ban at lint time |
| G-G | only the boot guard (`legacyGuard.ts`, 2 hits) names a legacy checkpoint column | `apps/server/app/experience/legacyReaders.test.ts` |
| G-H | no `v_` hash minted or recognised by live code; none survive the authoring routes (`assertNoLegacyHashes` in the `afterAll` of `authoring.itest.ts` and `api-matrix.itest.ts`); the CHECK constraints reject them (database) | `noLegacyWorld.test.ts`, `apps/server/test/legacyHashCensus.ts`, `store/newHashChecks.ts` |
| G-I | no provider content in `apps/web/dist` or `apps/authoring/dist` | `e2e/journeys/bundle-privacy.spec.ts` (+ `apps/authoring/scripts/assert-build.mjs` at build) |
| G-J | the pre-6.3 boot guard refuses a database holding a legacy object | `apps/server/app/store/legacyGuard.test.ts`, `apps/server/test/legacy-guard.itest.ts` |

## Testing

A full hermetic, deterministic suite spans unit → integration → browser e2e, plus a
synthetic prober. See **[TESTING.md](./TESTING.md)** for the layers, how to run each,
the harnesses, and how to add new tests.

```bash
pnpm test              # unit (hermetic, no DB)
pnpm test:integration  # integration (needs a seeded Postgres; see TESTING.md)
pnpm test:e2e          # Playwright browser journeys
pnpm probe <url>       # synthetic prober against a running instance
```
