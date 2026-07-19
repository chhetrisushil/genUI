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

## Flow 2 — Developer authoring

13. **PRD-to-UI** — Home → "From a PRD" → "Load a sample PRD" → Generate. The
    dashboard reflects the document's stated requirements.
14. **Publish** — In studio, click **Publish**. The gallery shows a Published
    badge; make an edit and it shows "unpublished edits". Publish again to
    advance the live version.
15. **Dual-mode share** — Share → Live → **Co-edit** → copy link. As Bob, open
    it: the shared view offers **Open co-author editor**, which loads the studio
    in guest mode (edits attributed to Bob, gated by the share token).
16. **No-code remap** — Edit mode → a widget's ⚙ → **Data source** tab → pick a
    different tool + params → **Remap**. The agent writes and validates the
    reshape; a `remap` checkpoint is recorded.
17. **Pin-comments** — Click 💬, select a widget, comment. Rearrange the layout
    (drag or a prompt) — the comment stays attached to the widget. The owner
    gets a notification.
18. **A/B test** — Author ▾ → **A/B test** → pick two checkpoints → Launch.
    Open the live view (`#/x/:id`), click the goal button as several "visitors"
    (New visitor), and watch conversion rates + lift update.
19. **Code generation** — Author ▾ → **Generate frontend code** → compile HTML
    or React → Download, or **Submit as changelist**. Review it under
    **Changelists** and Approve & merge.
