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

### The authoring boot guard (migrate before serve)

The authoring platform (`/api/authoring/*`, and the login-free authoring public pages at
`/api/authoring/public/<token>`) serves only a database whose authoring data has been rehashed to
sealed Experiences. **Until `pnpm --filter @genui/server migrate:authoring -- --confirm-live` has
recorded its migration, every one of those routes answers `503 authoring data not migrated`** — a
fresh database with no legacy authoring versions counts as migrated. The server says so in its boot
log and keeps serving everything else (dashboards, studio, Slack, MCP).

**A quarantined lineage keeps the guard closed.** The migration records nothing while any lineage
could not be converted, so the whole authoring surface — public pages of lineages that DID convert
and of ones that only ever had a legacy `v_` production pointer included — stays 503 until the
operator resolves the quarantine list (`migrate:authoring` prints it; `--verify` says
`convertedAll: false`). This is deliberate: fail loud, never a half-served estate, and no legacy
fallback reader exists for a public page. See `apps/server/app/authoring/README.md`.

At boot, with the guard open, the parked approval executions of `superseded` approvals are
cancelled (the rehash supersedes every pending approval; its gate run binds evidence that no longer
exists under that hash). Re-submit for approval after the migration.

### Readiness for the legacy drop (6.3 V1) - `migrate:dashboards --verify`, `migrate:status`

Both migrations print a machine-checkable "is everything converted": `migrate:dashboards -- --verify`
(every checkpoint still without a version, each with the reason a fresh in-memory conversion gives;
exit 0 only when none are left and the migration is recorded) and `migrate:authoring -- --verify`.
`pnpm --filter @genui/server migrate:status` composes both, is **read-only and idempotent**, itemizes
every blocker by class (`checkpoint-unconverted`, `authoring-lineage-quarantined`,
`authoring-unmapped-version`, `authoring-legacy-pointer`, `authoring-replay-mismatch`,
`authoring-unproven-authority`, the two `*-unrecorded` classes, ...) and prints `readyToDrop`
(exit 0 only when true). Two more classes: `checkpoint-fields-missing` (a row with a version but no
`fields` would lose its title, timeRange, filters and view kinds after the drop) and
`migration-in-progress` (read from `pg_locks`: a dashboards or authoring run holds its advisory lock;
status never takes the lock, it reports `readyToDrop: false`). Resolve a blocker first.

**One snapshot, enforced read-only.** `migrateStatus(client)` runs every query on the client it is
handed and opens no connection of its own. The CLI runs it inside
`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` (so dashboards, authoring, the pointer census and
the waiver digests describe one moment, and Postgres refuses any write); X1 calls the same function
with its own client inside its drop transaction as the in-lock re-check.
`authoring-census-disagrees` is kept as defence in depth: on one snapshot it can only fire if the
snapshot is inconsistent, which should now be impossible. Cost: `verifyAuthoring` replays every
migrated lineage's whole op chain (an `apply` plus a version hash per op), so it is CPU-bound and
scales with total ops; `verifyDashboards` reads NULL-version rows in keyset batches of 200, never all
the legacy JSON at once.

**Unproven versions are always archived (not a blocker).** `migrate:status` prints the archive plan:
every version with `authoring_hash_map.proven = false` has its original `blueprint_versions` row
copied by X1 into the in-DB `app.legacy_archive` before the table is dropped, and the count per class
(`archivePlan`: subjects, `legacy_archive` rows, source rows). V1 creates no table; the schema is the
typed contract in `apps/server/app/store/migrations/archive.ts`.

**Waivers need a real approver signature.** As a last resort a per-subject waiver is signed by an
approver with `ssh-keygen -Y sign -n genui-waiver` and verified with
`ssh-keygen -Y verify -n genui-waiver -f ops/waiver-allowed-signers -I <signedBy> -s <sig>`.
`ops/waiver-allowed-signers` ships with a comment header and NO keys: an operator adds approver keys
by PR. The signer (`signedBy`, which is the allowed_signers identity) must differ from the operator
running the drop (`--operator ID` or `$GENUI_OPERATOR`).

1. `migrate:status -- --report-dir DIR` writes each waivable subject as
   `DIR/<kind>__<id>.subject.json`: the canonical JSON of EVERY row (all columns except
   `updated_at`) of EVERY table X1 would archive or delete for it (for a lineage: versions, lineage,
   operations, reports, approvals, votes, promotions and public links). Its sha256 is the waiver's
   `contentSha256`; a vote cast or a link minted later voids the waiver.
2. The approver, after reading that file, writes the canonical waiver JSON (`kind`, `id`, `reason`
   of at least 20 characters, `signedBy`, `signedAt`, `contentSha256`; sorted keys, no whitespace)
   to `waiver.json` and runs `ssh-keygen -Y sign -n genui-waiver -f <key> waiver.json`.
3. **Waiver file format** (`--waive-file`, one file, signature embedded): a JSON array of
   `{ "waiver": { ...the six fields... }, "signature": "<contents of waiver.json.sig>" }`.
   The signed message is `canonicalJson(waiver)`, so the file's own formatting does not matter.

A missing, invalid or unlisted-signer signature, a waiver signed by the operator, a stale waiver
(names no current blocker) and a void waiver (subject changed since signing) are each an error
(exit 2) and cover nothing. There is no blanket flag. V1 validates and lists waivers; the drop
migration (X1) applies them.

The dashboards migration no longer refuses a row merely because the legacy columns cannot carry it
back. A reverse finding is lifted only when its code is on an explicit list
(`shared-handle-type-mismatch`, `unprojectable-reshaper`) AND `proveContentIdentity` finds no
difference between the row and the Experience; any other blocking reverse finding keeps the row
legacy (`refused`, named).

### The legacy drop (6.3 X1) - `migrate:drop-legacy` (IRREVERSIBLE; the operator runs it, never an agent)

Removes the pre-6.2 world: the table `app.blueprint_versions` and the columns
`app.checkpoints.public_layout` / `private_manifest`, and adds CHECK constraints so a `v_<sha1>`
pointer can never be written again (`blueprint_lineages.genesis_version|head_version|forked_from`,
`blueprint_operations.base_version|result_version`, and `version_hash` on `presubmit_reports`,
`approvals`, `blueprint_promotions`, `authoring_versions.version_hash` and `authoring_report_map.new_version`
must match `^sha256:[0-9a-f]{64}$`; every element of `authoring_versions.parents` must; the retired
`old_hash` / `old_version` / `old_report` columns are deliberately unchecked). Before it deletes anything
it copies into the in-database `app.legacy_archive` (payload JSON, `payload_sha256`, the signed waiver):
EVERY unproven authoring version (always, no waiver needed), and every waived checkpoint, lineage,
replay-acknowledgement and authority drop. **The archive is Postgres's canonical jsonb rendering of the row** (the exact stored values; jsonb columns are
already normalized by Postgres; float8 renders shortest-round-trip, NaN/Infinity as strings, bytea as hex;
the session timezone is pinned to UTC so a timestamptz renders the same whatever the connection's zone is):
the payload is `to_jsonb(row)` built by Postgres in an `INSERT ... SELECT` (a row never becomes a JS value, so a big
integer, a long decimal, `1e400` or a microsecond timestamp is kept exactly), a waived subject is archived
as its FULL rows (`updated_at` included; the signed digest still ignores `updated_at`, as in V1), and
`payload_sha256` is `sha256` of the UTF-8 bytes of `payload::text`, lower-case hex, computed by Postgres
(`archiveDigestSql` in `store/migrations/archive.ts`; the boot guard recomputes it with the same SQL).
A fresh database never has the old objects at all (`store/migrate.ts` and `scripts/app-tables.sql`
stopped creating them) and gets the same CHECKs from `migrateAppTables` (gated on there being no
`app.blueprint_versions`; idempotent by name), so a fresh database and a dropped one have the SAME schema
(compared with `pg_dump -s` in the integration suite) except `app.legacy_archive`, which only the drop
creates, and `app.drop_state`, which only `--export` creates (the freshness nonce, below). The migrations' own tests recreate the old objects through `store/migrations/legacy/ddl.ts`,
which also removes the CHECKs.

**State plainly: after COMMIT nothing in genUI can undo this.** Rollback is: restore the `pg_dump` you
took below AND deploy the previous release (6.2), whose code reads those tables. The JSONL export keeps
the old bytes readable but 6.3 has no code that re-ingests them (deliberately).

Runbook (every step is yours; `DATABASE_URL_LOOM` or `--database-url` names the target):

1. **Stop every server** that uses the database (a running 6.2 server would block on the locks; a 6.3
   server is not needed to run the drop).
2. **Boot a 6.3 server once** against the database (it refuses to start while a checkpoint is
   unconverted, which is the point) and stop it: that writes `2026-10-schema-generation-6.3`, the
   proof the drop requires. Run `migrate:dashboards` / `migrate:authoring` first if it refuses.
3. **Status**: `pnpm --filter @genui/server migrate:status` must print `readyToDrop: true` (exit 0).
   For a blocker you cannot resolve, have an approver sign a waiver (section above) and pass
   `--waive-file waivers.json --operator YOU`. **A waiver holds at boot only while `GENUI_WAIVE_FILE`
   (+ `GENUI_OPERATOR`) is supplied at EVERY server boot, until the drop archives the row**; after the
   drop the archive row alone covers it and the file is no longer needed (nor honoured).
4. **Dry run** (the default; runs every step inside the transaction, then ROLLS BACK, so the SQL and
   the CHECK validation are proven on your real data): `pnpm --filter @genui/server migrate:drop-legacy
   [-- --waive-file waivers.json --operator YOU]`. Read the plan it prints. **A dry run takes ACCESS
   EXCLUSIVE locks on 14 tables, 15 with `app.legacy_archive` (and `lock_timeout` is 15 s): do not run it under live traffic.** Stop the
   servers first, as in step 1.
5. **Export** (read-only except ONE write, the freshness nonce): `... migrate:drop-legacy -- --export ~/.genui/exports/pre-drop
   [--waive-file waivers.json --operator YOU]` writes `blueprint_versions.jsonl`,
   `checkpoints.legacy.jsonl`, `waived/*.jsonl` (each line is `to_jsonb(row)::text` verbatim, in primary-key
   order, Postgres's canonical jsonb rendering of the row) and `MANIFEST.json` (row count + sha256 of each file, the database name, cluster
   `system_identifier` and database oid, the live counts, the waived subjects). The directory must be new
   or empty. If you use waivers, export WITH the same `--waive-file` you will run live with.
   **The freshness nonce**: the export generates a random nonce (32 bytes, hex), commits it as a row of
   `app.drop_state` (`nonce, exported_at, manifest_sha256`; created IF NOT EXISTS) and records it in the
   manifest. That is the export's only write; the row is kept after the drop as an audit record and the
   drop report names it.
6. **Back up LAST**, AFTER `--export` and right before the live run (the dump must CONTAIN the export's
   nonce row, so a dump taken before the export is refused; nothing may write in between): `pg_dump -Fc genui_loom > ~/.genui/backups/pre-drop-$(date +%F).dump`
   (custom format; a plain-SQL dump is refused), then `shasum -a 256` of the file. Keep both.
7. **Live**: `... migrate:drop-legacy -- --confirm-irreversible --export-manifest
   ~/.genui/exports/pre-drop/MANIFEST.json --pgdump-file <the dump> --pgdump-sha256 <its sha> --operator YOU
   [--waive-file waivers.json]`. **`--pgdump-file` is required** and is VERIFIED, not just hashed: the CLI
   refuses unless it hashes to the attested sha, and the run refuses (before it takes a table lock) unless
   `pg_restore -l` reads it as a non-empty custom-format dump of THIS database (header `dbname` equals
   `current_database()`) that holds a `TABLE DATA app blueprint_versions` entry AND whose `app.drop_state`
   data (`pg_restore --data-only -n app -t drop_state -f -`) contains the manifest's nonce. No timestamp is
   compared (the dump header's time is the dumper's clock shown in the reader's zone), so the dump may come
   from any machine in any timezone. It also refuses unless the manifest verifies (every file's
   sha256, size and row count) and names this database (name, cluster `system_identifier`, database oid),
   and, INSIDE the locked transaction, the nonce row still exists and names this manifest's sha256, every export file recomputed from the live rows hashes the same
   (an UPDATE is caught, not just an INSERT) and the manifest's waived subjects equal this run's waivers.
   The sha is recorded in `schema_migrations.report` with the dump's database, the nonce it held and who ran it (the
   database `current_user` / `session_user` and the OS user).
8. **Verify**: `migrate:status` now says the drop already ran; start the server. A second
   `migrate:drop-legacy` is a no-op (exit 0, "already dropped").

What the live run does, in ONE transaction (any failure, a crash or `--dry-run` leaves the database
untouched): advisory lock; already dropped? no-op; `lock_timeout 15s` and ACCESS EXCLUSIVE on the
tables it touches; the in-lock re-check (the 6.3 marker, the export vs live counts, then
`migrateStatus` on the same client: every precondition, blocker and waiver signature); every waiver
signature verified again; `app.legacy_archive` is created and locked ACCESS EXCLUSIVE with the others;
the archive inserts (each READ BACK: digest, embedded signature, and `payload::text = to_jsonb(source)::text`
in SQL, including a row that was already there); the deletes a lineage-removal waiver covers (children
first, each count equal to the archive; refused if some other table cascades into an unarchived row); the
migrations a waiver left unrecorded are recorded; **every archived payload is compared with
`to_jsonb(source)` once more, in SQL, and every unproven version must have its row, BEFORE the drop** (abort
otherwise); `DROP TABLE`, `DROP COLUMN`; the CHECKs (`NOT VALID` then `VALIDATE`); the
`2026-10-drop-legacy` row, last.

**If the connection drops during COMMIT** the run prints `outcome unknown: re-run migrate:status` (exit 1),
not "rolled back": the transaction either committed or it did not. `migrate:status` says the drop already
ran if it did; do not re-run the drop until you know.

**Restoring.** Restore the `pg_dump` into a NEW database (`createdb`, then `pg_restore -d <new>`), point a 6.2
release at it, and never restore over the post-drop database (the record and the schema would disagree and
the boot guard would refuse it). After the drop, `migrate:dashboards` and `migrate:authoring` exit 0 with
"the legacy model is already dropped", and `migrate:status` on a database that never had the legacy world
reports it as a fresh baseline.

Exit codes: `0` dry run succeeded / dropped / already dropped; `1` not ready, or the run failed and
rolled back, or the schema and the record disagree; `2` refused before any write (bad arguments, an
unusable export or attestation, a waiver or signature that does not verify, another run holds the
lock). `1` is also "outcome unknown" (the connection died during COMMIT). Flags: `--dry-run`,
`--export DIR`, `--confirm-irreversible`, `--export-manifest FILE`, `--pgdump-sha256 HEX`, `--pgdump-file FILE`, `--waive-file FILE`, `--operator ID` (or
`$GENUI_OPERATOR`), `--allowed-signers FILE`, `--database-url URL`, `--report FILE`.

After the drop the boot guard (`store/schemaGeneration.ts`) knows three states: fresh baseline,
pre-drop (drop pending), post-drop. It REFUSES to start when the schema and the record disagree: the
drop recorded but the old objects present (a restored older dump), or the old objects gone with no
drop recorded (dropped by hand). `app.legacy_archive` rows count there as integrity evidence only (the
app role can write that table): **after the drop the archive is app-writable, so it is a record, not a
tamper-proof vault** (a row's digest and embedded signature can be re-verified from the row alone, but
nothing stops a role with write access from replacing both). The signature that authorizes a deletion is
verified by the drop, before it deletes; the `pg_dump` is the authoritative copy.

## Fitness guards (post-6.3)

Plain vitest files in the ordinary `pnpm test` (no extra CI job), plus one e2e spec and one lint
rule. Each ships a negative case proving it fires. Where they live:

| Guard | What it holds | Where |
|---|---|---|
| G-A | no declaration of the legacy model (`Blueprint`, `LayoutNode`, `PublicLayout*`, `*ExecutionManifest`...) outside `store/migrations/legacy/` (`Legacy*`, exact counts) | `apps/server/app/experience/noLegacyWorld.test.ts` |
| G-B | `packages/{ui-sdk,widgets-lit,renderer-terminal}` absent, no dependency, no lockfile entry | same |
| G-C / G-D | no `gx-*` element defined or drawn; no e2e spec selects one (`--gx-*` tokens and `data-gx-*` are the theming contract and stay legal) | same |
| G-F / G-F2 | no import of a deleted package or deleted shared symbol; nothing outside `store/migrations/**` imports the frozen `legacy/` directory; only the boot guard, scripts and tests import the migrations | same; Biome `nursery/noRestrictedImports` (`biome.json`) duplicates the package ban at lint time |
| G-G | only the listed modules read a legacy checkpoint column, with exact counts | `apps/server/app/experience/legacyReaders.test.ts` |
| G-H | `v_` hashes minted in one place (code); none survive the authoring routes (`assertNoLegacyHashes` in the `afterAll` of `authoring.itest.ts` and `api-matrix.itest.ts`); post-drop CHECK constraints reject them (database) | `noLegacyWorld.test.ts`, `apps/server/test/legacyHashCensus.ts`, `2026-10-drop-legacy.ts` |
| G-I | no provider content in `apps/web/dist` or `apps/authoring/dist` | `e2e/journeys/bundle-privacy.spec.ts` (+ `apps/authoring/scripts/assert-build.mjs` at build) |
| G-J | the boot guard's schema-generation table | `apps/server/app/store/schemaGeneration.test.ts` |

## Retiring the legacy world

There is no legacy model left to run; what remains is data. The one-time, irreversible drop of the
old tables and columns (`migrate:drop-legacy`) is an operator action: follow the runbook in
"The legacy drop (6.3 X1)" under **Operating** above (`migrate:status` must print `readyToDrop: true`
first). `store/migrations/legacy/` is frozen migration code, to be deleted after the drop plus a grace period.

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
