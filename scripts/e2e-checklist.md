# GenUI end-to-end demo checklist

Prereqs: `.env` filled in, database up (`pnpm db:local:start` then `PGPORT=5433 pnpm db:setup`
for the local cluster on :5433 - plain `pnpm db:setup` targets :5432 - or point `DATABASE_URL_*`
at your own Postgres), `pnpm dev` (server on :8787, Vite on :5173). Open http://localhost:5173.
First time here? See docs/getting-started.md. This is a manual walkthrough on your dev databases;
the automated suites use their own scratch databases.

> **No Gemini key? Still works.** With `GEMINI_API_KEY` unset (or
> `GENUI_LLM_OFFLINE=1`), generation falls back to a deterministic offline
> provider — you get a standard sales-&-inventory dashboard (labelled as an
> offline fallback) so every non-LLM feature below is demoable. A live key also
> auto-falls-back on a 429/quota error.

## Flow 1 — Customer self-service

1. **Login** as **Alice** (all regions).
2. **Generate** — prompt: *“Show me sales trends vs inventory levels over the last
   week”*. Watch the staged progress, then the dashboard renders progressively:
   the P0 primary chart first, P1 widgets in one batched `/api/hydrate` call
   (check the Network tab), P2 widgets only when scrolled into view. A
   **time-range picker** appears in the topbar, seeded to the dashboard's
   derived window (e.g. 7d); switching it (24h / 7d / 30d / 90d / 12m / Custom)
   re-fetches every time-bound widget for the new window — data-only, no LLM,
   no checkpoint (verify the event log doesn't grow). Bucket size adapts to the
   span (hourly for 24h, daily up to 90d, weekly beyond) so a 12-month view
   isn't hundreds of daily points.
3. **LLM-free reload** — stop the server, restart with `GEMINI_API_KEY` unset,
   reload the dashboard. It hydrates fresh live data purely from the saved
   execution manifest — no LLM in the render path.
4. **Refine (LLM)** — in the chat: *“add average order value”* → a new card
   appears, a `prompt` checkpoint is added.
5. **Refine (no-LLM fast path)** — *“make the revenue trend bigger”*,
   *“remove the top products table”*, *“move the region bars to the top”* apply
   **instantly with no LLM call** (mechanical layout edits). Only data/content
   changes fall through to the model. (`psql` the durable log to confirm no
   `refine`/`generate` step was emitted for these.)
6. **Click a widget to reference it in chat** — click a widget’s title bar: it
   gets an **IN CHAT** tag and the composer shows a *“↳ referencing …”* chip.
   Now *“make it bigger”* / *“remove it”* resolve to that widget without naming
   it. The sent message records the widget context.
7. **Edit mode** — toggle **Edit**: drag a widget by its header, resize via the
   corner handle, ⚙ to change title/priority/data source, ✕ to remove. Each edit
   is a `visual` checkpoint. Reload — everything persisted.
8. **History** — the History rail stays pinned at the bottom; scrub to an old
   version (read-only banner, data renders), **Restore** it or **Fork from here**.
   Click the newest dot to return to latest (banner clears).
9. **Execution plan** — click **⚡ Plan**: a panel visualizes the deterministic
   hydration DAG — nodes in topological **waves**, each showing its tool, opaque
   handle, schema pin, reshape mode (**built-in** vs sandboxed **script**),
   priority, and dependencies.
10. **Live share (RBAC)** — Share → *Live blueprint* → copy link. Switch the user
    picker to **Bob** (EMEA only) and open the link: same dashboard, EMEA-only
    data — the blueprint re-executed under Bob’s permissions.
11. **Snapshot share (region-scoped)** — Share → *Frozen snapshot*. The frozen
    data is tagged with the sharer's region scope: a recipient may open it only
    if their allowed regions **cover** that scope. Alice (all regions) snapshot →
    Bob (EMEA-only) is denied (403 — the snapshot spans regions Bob can't see);
    a snapshot whose scope Bob covers opens identically for both (banner shows
    the freeze time).
12. **Fork & remix** — Fork needs edit rights, so create a **Co-edit** live link (step 18), open
    it as Bob and click **Fork & Remix** (a review link or a snapshot shows no fork button), then
    prompt *“filter for EMEA only”* — the copy pivots, the original is untouched.
13. **Tool discovery** — the ops hooks require an **admin** bearer token now
    (`GENUI_ADMIN_USERS`, default `alice`): grab one with
    `TOKEN=$(curl -s localhost:8787/api/auth/login -d '{"userId":"alice"}' | jq -r .token)`,
    then `curl -XPOST -H "Authorization: Bearer $TOKEN" localhost:8787/api/admin/tools/add-forecast`.
    Within ~2 min (poll + 2-sighting flap guard) the **🔔 bell** badge increments
    and the chat shows *“🧭 New capability available: sales.forecast”* with a
    quick-action. Discoveries that fired while you were on the home page are
    replayed into the chat when you next open a dashboard.
14. **Drift repair** — `curl -XPOST -H "Authorization: Bearer $TOKEN" localhost:8787/api/admin/tools/drift-summary`
    (renames the backend’s output fields; reuse the admin `$TOKEN` from step 13),
    then reload: the revenue card returns
    with a **REPAIRED** tag, the chat shows the 🔧 repair card, and a `repair`
    checkpoint holds the LLM-rewritten reshape script.
15. **Audit trail** — `psql genui_loom -c "select event_type, count(*) from events
    group by 1 order by 2 desc"` — every LLM call, MCP dispatch, and sandbox eval
    is in loom’s durable event log.

## Flow 2 — Developer authoring

16. **PRD-to-UI** — Home → *From a PRD* → *Load a sample PRD* → Generate. The
    dashboard reflects the document’s stated requirements.
17. **Publish** — click **Publish**. The gallery shows a *Published* badge; make
    an edit → *unpublished edits*; publish again to advance the live version.
18. **Dual-mode share** — Share → Live → **Co-edit** → copy link. As Bob, open it:
    the shared view offers **Open co-author editor**, loading the studio in guest
    mode (edits attributed to Bob, gated by the share token).
19. **No-code remap** — Edit mode → a widget’s ⚙ → **Data source** tab → pick a
    different tool + params → **Remap**. For a known tool→widget this is
    **LLM-free** (built-in reshaper); otherwise the agent writes & validates a
    reshape. A `remap` checkpoint is recorded.
20. **Pin-comments** — click 💬, select a widget, comment. Rearrange the layout
    (drag or a prompt) — the comment follows the widget. The owner is notified.
21. **A/B test — dashboards** — Author ▾ → **A/B test** → pick two checkpoints →
    Launch. Open the live view (`#/x/:id`), click the goal button as several
    *New visitor*s, and watch conversion rates + lift update.
22. **A/B test — widgets** — Edit mode → a widget’s ⚙ → **🧪 A/B test this
    widget** → define variant B (widget type, data source, title) → Launch. The
    serve view shows the same dashboard with just that one widget differing per
    variant; results/lift track as with dashboard tests.
23. **Code generation** — Author ▾ → **Generate frontend code** → compile HTML or
    React → Download, or **Submit as changelist**. Review under **Changelists**
    and Approve & merge.

## Durability & live collaboration (A2UI)

24. **Durable chat** — after generating/refining, **hard-reload** the studio: the
    whole conversation is restored from the durable A2UI chat surface (it used to
    be lost). Forks start with a fresh conversation.
25. **Live multi-viewer sync** — open the same dashboard in two windows: Alice
    (owner) and Bob (co-author via the editor share from step 18). Bob sends a
    refine → **Alice sees Bob’s message and the agent reply appear live**, no
    reload.
26. **Notifications bell** — the header **🔔** shows an unread count and a
    dropdown of recent capabilities / repairs / comments. Clicking a
    dashboard-linked notification (a comment or a drift repair) opens that
    dashboard. Read-state is **per user**: Alice marking a broadcast read does
    **not** clear it for Bob.
