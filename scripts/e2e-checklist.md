# GenUI end-to-end demo checklist

Prereqs: `.env` filled in (`GEMINI_API_KEY` set), `pnpm db:setup` run once, `pnpm dev`
(server on :8787, Vite on :5173). Open http://localhost:5173.

1. **Login** as **Alice** (all regions).
2. **Generate** — prompt: *“Show me sales trends vs inventory levels over the last
   week”*. Watch the staged progress (“Understanding intent → Composing layout →
   Wiring data sources”), then the dashboard renders progressively: the P0 primary
   chart first, P1 widgets in one batched `/api/hydrate` call (check the Network
   tab), P2 widgets only when scrolled into view.
3. **LLM-free reload** — stop the server, restart it with `GEMINI_API_KEY` unset,
   reload the dashboard. It hydrates fresh live data purely from the saved
   execution manifest (the chat notes it loaded “no LLM involved”).
4. **Refine** — in the chat: *“add average order value”* → a new card appears, a
   `prompt` checkpoint is added.
5. **Edit mode** — toggle **Edit**: drag a widget by its header, resize via the
   corner handle, open ⚙ to change its title or hydration priority, ✕ to remove.
   Each edit is a `visual` checkpoint. Reload — everything persisted.
6. **History** — open the History rail: scrub to an old version (read-only banner),
   **Restore** it (new `restore` checkpoint) or **Fork from here**.
7. **Live share (RBAC)** — Share → *Live blueprint* → copy link. Switch the user
   picker to **Bob** (EMEA only) and open the link: same dashboard, but every
   widget shows EMEA-only data — the blueprint re-executed under Bob’s
   permissions.
8. **Snapshot share** — Share → *Frozen snapshot*: both Alice and Bob see the
   identical frozen payloads (banner shows the freeze time).
9. **Fork & remix** — from the shared view click **Fork & Remix**, then prompt
   *“filter for EMEA only”* — the copy pivots, the original is untouched.
10. **Tool discovery** — `curl -XPOST localhost:8787/api/admin/tools/add-forecast`.
    Within ~2 minutes (poll + 2-sighting flap guard) the chat shows “🧭 New
    capability available: sales.forecast” with a quick-action that adds a
    forecast widget.
11. **Drift repair** — `curl -XPOST localhost:8787/api/admin/tools/drift-summary`
    (renames the backend's output fields), then reload the dashboard: the revenue
    card comes back with a REPAIRED tag, the chat shows the 🔧 repair card, and a
    `repair` checkpoint holds the LLM-rewritten reshape script.
12. **Audit trail** — `psql genui_loom -c "select event_type, count(*) from events
    group by 1 order by 2 desc"` — every LLM call, MCP dispatch, and sandbox eval
    is in loom's durable event log.
