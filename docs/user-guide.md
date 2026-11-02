# User guide

For people using genUI: describing a dashboard, refining it, sharing it, publishing it, embedding it,
and approving changes. Setup and operations are covered in [getting-started.md](./getting-started.md)
and [operations.md](./operations.md); every setting is in [configuration.md](./configuration.md).

genUI turns a sentence into a dashboard whose widgets read live data through tools. The dashboard is
saved as a compiled, deterministic blueprint, so opening it again does not call the model: only
generating and refining do.

## Contents

- [Signing in](#signing-in)
- [Create a dashboard](#create-a-dashboard)
- [Refine and edit](#refine-and-edit)
- [History](#history)
- [Filters](#filters)
- [Sharing and roles](#sharing-and-roles)
- [Fork and remix](#fork-and-remix)
- [Publishing](#publishing)
- [Embedding a published page](#embedding-a-published-page)
- [Applications and the console](#applications-and-the-console)
- [The authoring app](#the-authoring-app)
- [Approvals and the two-person rule](#approvals-and-the-two-person-rule)
- [What a viewer can see](#what-a-viewer-can-see)
- [Notifications](#notifications)
- [A/B tests and code generation](#ab-tests-and-code-generation)
- [The Slack bot](#the-slack-bot)
- [MCP Apps](#mcp-apps)

## Signing in

Open the studio (<http://localhost:5173> in dev, or the server's own origin in production). The
sign-in screen lists the users in the database. A fresh `pnpm db:setup` seeds two demo users:

| User | Data access |
|---|---|
| **Alice** | All regions (NA, EMEA, APAC, LATAM). Also the default admin (`GENUI_ADMIN_USERS`). |
| **Bob** | EMEA only |

Use the **viewing as** selector in the header to switch user; the same dashboard then renders with
that user's data (the blueprint is re-executed under their permissions). This is how you demonstrate
region-aware sharing: Alice sees every region, Bob sees EMEA.

**Password mode.** The server runs in `open` mode by default: any known user id signs in with no
password (dev and demo only). With `GENUI_AUTH_MODE=password`, `POST /api/auth/login` verifies a
per-user scrypt hash, an admin sets passwords with `POST /api/admin/users/:id/password`, and
`GENUI_BOOTSTRAP_ADMIN=userId:password` seeds the first admin.

**Signing in under password mode.** Every bundled UI asks the server which mode it is in
(`GET /api/auth/mode`, public, returns only `{"authMode":"password"}`) and, in password mode, shows a
user id and password form instead of the user picker: the studio and authoring app in the browser,
and the terminal studio with a masked password prompt. A failed attempt shows one message, "Invalid
user or password.", whether the user does not exist, has no password yet, or typed the wrong one. The
password is sent once in the login request body and is never stored, logged or put in a URL; the
field is cleared after every attempt. Because the password is not kept, a reload signs you out and
asks again, and the **viewing as** switcher is replaced by a **Sign out** button (switching identity
is the demo-mode lever, not a password-mode feature). The terminal studio's `--user` fast path is
skipped in password mode. API clients call `POST /api/auth/login` with `{ "userId", "password" }`
(`GenUIClient.login(userId, password)` does this). A real identity provider plugs into
`verifyCredential()` in `apps/server/app/http/auth.ts`. Tokens last 12 hours by default
(`GENUI_AUTH_TTL_SECONDS`) and logging out revokes the token durably.

## Create a dashboard

On the home page, **What do you want to see?** offers four ways in:

- **Prompt** - type a request, for example *"Show me sales trends vs inventory levels over the last
  week"*. You see staged progress, then the dashboard renders progressively: the primary chart first,
  the next widgets in one batched request, lower widgets only when scrolled into view.
- **From a PRD** - paste or drop a requirements document (there is a *Load a sample PRD* chip). The
  agent grounds the dashboard in it plus UX principles.
- **Report form** and **Report wizard** - a guided form or a multi-step wizard rather than a free
  prompt.

Generation also captures the filters the dashboard can be re-scoped by (see [Filters](#filters)).
Without a Gemini key, or with `GENUI_LLM_OFFLINE=1`, you get a standard sales-and-inventory dashboard
labelled as an offline fallback.

Your dashboards appear under **Your workspaces** with a **Draft** or **Published** badge, an
*unpublished edits* badge when the head moved past the published version, and a version count.

## Refine and edit

- **Chat refine.** Type a change in the chat, for example *"add average order value"*. A new
  checkpoint (`prompt`) is recorded. Mechanical layout requests (*"make the revenue trend bigger"*,
  *"remove the top products table"*, *"move the region bars to the top"*) apply instantly with no
  model call; only data and content changes go to the model.
- **Reference a widget.** Click a widget's title bar: it gets an **IN CHAT** tag and the composer shows
  a *referencing ...* chip, so *"make it bigger"* or *"remove it"* resolve to that widget.
- **Edit mode.** Toggle **Edit**: drag a widget by its header, resize with the corner handle, use the
  gear for title, priority and **Data source**, and the cross to remove. Each edit is a `visual`
  checkpoint and persists across reloads.
- **No-code data remap.** In a widget's gear, **Data source**, pick a different tool and parameters and
  **Remap**. For a known tool and widget pairing this needs no model (a built-in reshaper); otherwise
  the agent writes a reshape script and proves it in a sandbox. A `remap` checkpoint is recorded.
- **Time range.** A picker in the top bar (24h / 7d / 30d / 90d / 12m / Custom) re-fetches every
  time-bound widget. It is data-only: no model, no new checkpoint.
- **Execution plan.** The **Plan** button shows the deterministic hydration plan: tools in waves with
  their handle, schema pin, reshape mode, priority and dependencies. It is visible to people who may
  edit the dashboard.
- **Drift repair.** If a backing tool's output shape changes, widgets show an error until the dashboard
  is opened by its owner or an editor, who triggers a repair: a mechanical re-pin, or a model-written
  reshape script, recorded as a `repair` checkpoint with a **REPAIRED** tag. Viewers never trigger a
  repair.
- **Comments.** Click the comment icon, select a widget and comment. Comments are keyed to the
  component, so they follow it when the layout changes. The owner is notified.

## History

The history rail at the bottom lists checkpoints. Click one to preview it read-only; **Restore** makes
it the head (a new checkpoint whose parent is the current head) and **Fork from here** starts a new
dashboard from it. Click the newest dot to return to the latest.

## Filters

Generating a dashboard also captures **every dimension it can be re-scoped by**, read from the input
schemas of the tools its widgets bind to, not from anything the model claims. The catalogue lands on
the public layout as `layout.filters`:

- **`dashboard`** - parameters two or more widgets accept, so setting one re-scopes the page
  coherently (plus `timeRange`, always page-level).
- **`byComponent`** - every filter each individual widget accepts.

Each entry carries its value domain (enum options unioned across widgets), whether it is required,
whether it takes a list, and the literal generation baked, if any. Parameter *names* are public, since
a viewer has to pick one, while which tool is called and how stays private.

The captured set is the tool's whole surface, not just what the plan wired up, so a dashboard can be
filtered by a dimension the composer never touched:

```jsonc
// POST /api/hydrate  → applies to exactly the widgets that accept `region`
{ "dashboardId": "…", "requests": [...], "params": { "region": "EMEA" } }
```

Hydration enforces this per node against the schema captured at compose time (`PlanStep.filterable`,
pinned by the same `expectedSchemaHash`), so a filter can never send a tool an argument it does not
accept.

### The controls a viewer actually sees

The catalogue renders itself. Every surface built on `<canvas-grid>` (the studio, a share link, the
published `<genui-page>` embed) draws:

- a **page-level filter bar** above the grid for `filters.dashboard`, and
- a **per-widget menu** (the funnel in a widget's title bar) for the dimensions only that widget
  accepts.

Each spec becomes the same `FormField` the wizard and form widgets use, so an enum with a value
domain is a `<select>` (with a blank "clear" choice unless the tool requires the parameter), a list
is a multiselect, a boolean is a checkbox. Applying one re-hydrates in place: no model, no
checkpoint, no navigation. A widget's own filter rides on that widget's request entry alone, so it
re-fetches one widget and cannot leak to a sibling that declares the same parameter name:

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

The studio keeps its own top-bar time picker, so the bar omits the window control there; a share or
embed, which has no picker of its own, renders it in the bar. A dashboard whose composer authored its
own `controls` widget keeps that panel and the derived bar stays out of the way, since two panels would
fight over one `params` map.

## Sharing and roles

**Share** on a dashboard (owner only) creates a link of the form `<origin>/#/s/<token>`. Choose a mode
and, for a live link, what the recipient can do:

| Role | How you get it | What you can do |
|---|---|---|
| **Owner** | You created the dashboard | Everything: refine, edit, share and revoke links, publish, delete |
| **Editor** (*Co-edit*) | A **live** link with *Co-edit* | View, refine, edit layout, remap data, restore, fork, comment. Opens in the studio as a guest co-author (`?share=` token), edits attributed to you |
| **Reviewer** (*Review*) | A **live** link with *Review* | Live preview and pin-comments only |
| **Snapshot** | A **frozen snapshot** link | A read-only view of one checkpoint's data as it was when frozen; comments allowed. Always review-level |

Rules worth knowing:

- A live link is **RBAC-aware**: it re-executes the blueprint under the *recipient's* permissions. Open
  Alice's link as Bob and you see the same dashboard with EMEA-only data.
- A snapshot is tagged with the sharer's region scope. A recipient may open it only if their allowed
  regions **cover** that scope. Alice's all-regions snapshot is refused (403) for Bob, while a snapshot
  whose scope Bob covers opens identically for both. A refused recipient is granted nothing, and is not
  added to the dashboard's live audience.
- Anyone who opens a live link joins that dashboard's live audience, so a refine by a co-author shows
  up in the owner's chat without a reload.
- The owner can list and **revoke** links. A link created through the API may also carry an expiry
  (`expiresInSeconds`); the dialog creates non-expiring links.
- A shared view requires being signed in. The unauthenticated way to expose a dashboard is
  [publishing](#publishing).

## Fork and remix

From a shared view with **Co-edit** access, **Fork & Remix** copies the checkpoint into a dashboard
you own (titled `... (remix)`); prompt it freely, for example *"filter for EMEA only"*, and the
original is untouched. A review or snapshot link cannot fork: a fork copies the data providers into a
dashboard you own, so it needs edit rights. **Fork from here** in the history rail is the same on your
own dashboards.

## Publishing

**Publish** (owner only) gives a dashboard a stable, login-free public link, `https://<host>/p/<token>`,
that renders the **published** version: the checkpoint that was head when you published. Later edits
show as *unpublished edits* and go live when you publish again. **Unpublish** takes the link down.

A public page hydrates under the **publisher's** data scope (publishing is an explicit "expose this
data slice" act), with no login and no model call at view time. What crosses to the viewer is the
compiled blueprint and data, never the tools, arguments, scripts or the prompt (see
[What a viewer can see](#what-a-viewer-can-see)).

## Embedding a published page

Author a page in the console (`#/console`), group it under an application, and **Publish** it to get a
stable public link. The page renders the live blueprint (deterministic manifest + opaque-handle
hydration, no login, no LLM at view time). Link it into your app's navigation two ways:

```html
<!-- 1. iframe the public URL -->
<iframe src="https://genui.host/p/<token>"></iframe>

<!-- 2. or mount the distributable web component (renders inline) -->
<script src="https://genui.host/genui-page.js"></script>
<genui-page token="<token>" base-url="https://genui.host"></genui-page>
```

`GET /api/public/apps/<slug>/nav` returns the application's navigation manifest (published pages and
their tokens) so you can build your own menu. The `/p/:token` page is served with
`Content-Security-Policy: frame-ancestors *`, so it can be framed from any origin.

### Per-viewer scoping (SSO)

By default a published page hydrates under the **publisher's** RBAC scope: every viewer sees the same
data. To scope each end-user to **their own** data, enable per-viewer auth on the application (console,
*Viewer access*: set a signing secret and "Require a per-viewer token"). Your app's **backend** then
mints a short-lived token per end-user and passes it to the embed:

```html
<genui-page token="<token>" base-url="https://genui.host"
            viewer-token="<viewer-token>"></genui-page>
<!-- iframe embeds send it as the X-Viewer-Token header on the hydrate request. -->
```

The token is `base64url(payload).base64url(HMAC_SHA256(payload, secret))`, the same recipe as genUI's
own auth token. Sign it **server-side** (never ship the secret to the browser):

```js
import { createHmac } from "node:crypto";
const payload = { sub: userId, regions: ["EMEA"], aud: applicationId,
                  exp: Math.floor(Date.now() / 1000) + 300 };            // ≤ short-lived
const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
const sig  = createHmac("sha256", SECRET).update(body).digest("base64url");
const viewerToken = `${body}.${sig}`;
```

genUI verifies the signature, expiry, and `aud`, then intersects `regions` with the known set (a token
can never widen scope) and hydrates under that viewer. Missing or invalid tokens are rejected (401).
Applications that don't enable per-viewer auth keep the publisher-scoped behavior. The secret is per
application and write-only in the console.

## Applications and the console

The console (**Console** in the header, route `#/console`) groups pages into a target application:

1. Create an application (name and an optional URL slug).
2. Attach existing dashboards to it, or choose **Author a new page...**, which opens the generator
   grounded on the application's brand guide and attaches the new page.
3. Give each page a nav label, **Save navigation**, and **Publish** pages to get their public URLs.
4. Set the **Brand style** tokens (accent, background, panel, text) and optional brand and UX guidance
   for the composer; they are applied live to the application's published pages.
5. Optionally configure **Viewer access** (SSO) as above.

The application's public navigation manifest is shown on the page (`/api/public/apps/<slug>/nav`).

## The authoring app

A second, separate app for developers who treat a blueprint like source code. It lives at
`/authoring/` on the server (port 5174 in dev) and signs in the same way as the studio. It offers:

- **Version-controlled blueprints**: lineages, a version graph, an operation log you can scrub back
  through, and fork, rebase and three-plane merge (conflicts are listed, never silently resolved).
- **Operations** to edit the layout tree, a **Preview** with live data, a refine chat, and an ingest
  dialog to start from a document or a sketch.
- **Governance**: presubmit checks, request approval, then **promote** to a production pointer.
- **Localization** of the blueprint's text.
- **Publish a public link**: once a version is promoted, `Publish a public link` gives a login-free
  page at `https://<host>/authoring/a/<token>`.

Two things to know about that link. First, it is a different surface from the studio's `/p/<token>`
pages: the two token spaces are separate. Second, `/a/<token>` **has no redirect today**: only the
prefixed `/authoring/a/<token>` URL works, and a bare `/a/<token>` is served the studio shell. Use
the URL the authoring app shows you.

## Approvals and the two-person rule

Promoting a blueprint in the authoring app goes through an approval: you **submit** a version for
approval (presubmit must pass first), naming approvers and a quorum; approvers see it under
**Awaiting your approval** and vote approve or reject (any reject settles it; approvals at or above the
quorum approve it).

By default this is a **two-person rule**:

- You must name at least one approver other than yourself (otherwise 422).
- Your own vote is refused with the same 404 a non-approver gets, so the vote route does not reveal
  which approvals exist.
- Only a listed approver can vote or reject.

Single-user and dev installs can restore the old behaviour (empty approvers means any signed-in user
may vote; self-votes count) by starting the server with `GENUI_ALLOW_SELF_APPROVAL=1`. It is read
once at boot and the server logs a warning while it is on. Leave it off anywhere real.

### A vote is on what you were shown

Every vote carries a **review digest**: a fingerprint of what the approval screen shows. The server
recomputes it from what is stored when your vote arrives; if it no longer matches, your vote is
refused with a 409 and **not counted** (a vote with no digest is refused with a 400). The approval
gate records the same digest when it parks, and the settling grant is bound to that one park, so it
cannot settle a different gate or a later park. An approval that was already waiting before this
existed needs no action: its digest is computed from the stored approval rather than read from the
gate.

**What the digest binds:** the blueprint, the exact sealed version and presubmit report (both
content hashes), the quorum and approver list, and the two things the creator can still change after
submitting and that the approval screen draws: the blueprint's **title** and the owner's **custom
components**. If the creator edits either, pending votes are refused until they **resubmit**: a new
approval with a fresh digest (the old one stays pending and can simply be ignored).

**What it does not bind:** your locale and the translation files (they differ per viewer), and the
built-in widgets (they change only with a deploy, which would otherwise strand every pending
approval). Renderer coverage, tool drift and required translations are re-checked when the version
is promoted.

## What a viewer can see

"Viewer" means *whoever is reading the dashboard in this request* (a review or snapshot link, a
published page); it is never a role on its own. Viewers are shown only what the page needs:

- **No provider detail.** Viewers get the compiled blueprint and the data. Tool names, arguments,
  schema pins, scripts, and the generate prompt are never sent. Labels and chat lines a viewer reads
  are neutral ("Generated dashboard", "Refined dashboard", "Updated the dashboard"); the real prompt
  and agent reply are for the owner and editors. The developer view of a dashboard (its **Plan** and
  remap) needs edit rights.
- **Region scoping.** Data is limited to the viewer's allowed regions (or the publisher's on a
  published page).
- **The tool catalogue is not secret.** Tool-catalogue names and notices ("New capability available:
  ...") are visible to every signed-in account, because they describe the catalogue every signed-in
  user can list. That is a ruled exemption, not a leak. A viewer never sees per-dashboard tool wiring.
- Live updates reach only the dashboard's audience: the owner plus each user who opened it through a
  still-live link, at that user's most privileged link.

## Notifications

The bell in the header shows an unread count and recent events: new or changed tool capabilities, drift
repairs, and comments. Clicking a dashboard-linked notification opens that dashboard. Read state is per
user: Alice marking a broadcast read does not clear it for Bob. Tool discovery works by the server
polling the tool catalogue; an admin can simulate a new tool or a drift for a demo with
`POST /api/admin/tools/add-forecast` and `POST /api/admin/tools/drift-summary` (admin bearer token
required).

## A/B tests and code generation

- **A/B tests.** *Author, A/B test*: pick two checkpoints as variants A and B, sticky bucketing, and see
  conversion rates with lift. A live serve view is at `#/x/<experimentId>`. A single widget can be
  tested too (gear, *A/B test this widget*).
- **Code generation for legacy codebases.** *Author, Generate frontend code* compiles a dashboard to a
  self-contained HTML file or a React and TypeScript component tree, with a point-in-time data
  snapshot embedded, so a team without the genUI runtime can drop it in. **Submit as changelist**
  routes it to an owning team; review it under **Changelists** (`#/changelists`) and **Approve and
  merge**.

## The Slack bot

The Slack bot is genUI with chat as its front end. Describe what you want to see and it builds,
publishes and renders the dashboard **in the channel**; reply in that thread to change it.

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

**Slack draws the charts.** Widgets map onto Block Kit's own `data_visualization` (line/bar) and
`table` blocks, so they are interactive, themed to each reader's Slack, legible on a phone, and the
numbers stay selectable and searchable.

Slack's limits shape the rest: **two chart blocks per message**, 20 points per series, every series
needing a value at every category. A 90-day series is resampled onto a shared 20-column axis
(averaged, so the trend keeps its shape), and any chart beyond the second rides along as one image.

Three renderings, best-first, degrading per-widget where it can and whole-message when it must:

| | what it is | when |
|---|---|---|
| **native** | Slack's `data_visualization` + `table` blocks | default |
| **image** | genUI's own SVG (`packages/shared/src/chart-svg.ts`), rasterised with resvg, no headless browser | for widgets past Slack's chart limit, or if a workspace rejects the new blocks |
| **text** | unicode bars, sparklines, fixed-width tables | if there is no font to render with, or an upload fails |

The message always carries the numbers in its `alt_text` and notification text, so a screen reader, a
phone preview and Slack search get content rather than "an image", and a rejected rendering costs a
retry, never the answer.

Setup: create a Slack app, enable **Socket Mode**, add the bot scopes `app_mentions:read`,
`chat:write`, `files:write`, `im:history`, `im:read`, subscribe to the `app_mention` and `message.im`
events, then:

```bash
SLACK_BOT_TOKEN=xoxb-…            # OAuth & Permissions → Bot User OAuth Token
SLACK_APP_TOKEN=xapp-…            # Basic Information → App-Level Token (connections:write)
GENUI_SLACK_PRINCIPAL=alice       # the genUI user the bot builds as
GENUI_PUBLIC_ORIGIN=https://…     # optional: enables the "Open live dashboard" button
```

Socket Mode means **no public ingress**: no tunnel, no request-signature verification, nothing to
expose. The bot stays off unless both tokens are set (and with a bot token but no principal it logs
why and does not start). Its copy follows `GENUI_SLACK_LOCALE`.

To iterate on the message design without a workspace, print the blocks and open them in Slack's own
renderer:

```bash
node apps/server/bin/slack-preview.mjs <dashboard-public-token>
# → writes the PNG the bot would post, and a Block Kit Builder link for the
#   text fallback
```

## MCP Apps

genUI is also an **MCP server with an MCP Apps UI** (SEP-1865, `io.modelcontextprotocol/ui`), so any
host that implements the extension (Claude, VS Code Copilot, Goose) can open a published dashboard and
render it *inline in the conversation*, live data and all. It runs alongside the API (default port
`8789`; `GENUI_MCP_APPS_PORT=0` disables it).

| Tool | Who calls it | What it does |
|---|---|---|
| `genui_list_dashboards` | model | published dashboards + their public tokens |
| `genui_open_dashboard` | model | renders a dashboard from its token |
| `genui_dashboard_data` | the rendered view | re-reads data (the refresh button) |
| `genui_generate_dashboard` | model | generates a NEW dashboard from a prompt, publishes it, renders it |

What crosses the boundary is exactly what a public page shows: **published** artifacts only, hydrated
under the publisher, carrying data and no provider spec. The UI itself is ONE static, content-pinned
`ui://genui/dashboard-host` template (loom ADR 0072's discipline): genUI never generates markup per
dashboard, so the rendered page is a pure function of (pinned template, payload).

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

Then ask Claude: *"list my genUI dashboards"*, then *"open the sales board"*.

### As a remote connector (tunnelled)

A hosted client (claude.ai) takes a URL and OAuth, and nothing in between: it cannot send an
`Authorization` header. So the token may ride in the **path** instead, the same unguessable-capability
shape as a published page:

```
https://<tunnel-host>/t/<GENUI_MCP_APPS_TOKEN>          # the connector URL
https://<tunnel-host>/t/<GENUI_MCP_APPS_TOKEN>/app      # the app channel
```

A URL is likelier to be logged or shoulder-surfed than a header, so prefer the header wherever the host
allows one, and treat a tunnelled port as public: it is reachable by anyone who learns the URL, and the
token is all that stands in the way. `/.well-known/*` answers 404 (no OAuth here), which is what lets
the host connect unauthenticated rather than stalling on discovery.

To develop the template without a host in the loop, run the dev host, a minimal MCP Apps host that
mounts the real `ui://` resource in a sandboxed iframe:

```bash
node apps/server/bin/mcp-app-preview.mjs <public-token>   # → http://localhost:8790
```
