# @genui/server

The genUI server: a [loom](../../../loom) app (`app/config.ts` is its `defineConfig`) that composes,
refines, repairs and serves dashboards, and exposes them over HTTP + SSE, an internal domain MCP
server, an optional MCP Apps server and an optional Slack bot. It runs durable flows on a Postgres
event log, hydrates widgets through opaque handles, and serves the built studio and authoring apps from
one origin. This README describes the server's internals; for setup see
[docs/getting-started.md](../../docs/getting-started.md), for every setting
[docs/configuration.md](../../docs/configuration.md), and for running it
[docs/operations.md](../../docs/operations.md).

```
app/
  main.ts                boot: legacy guard, migrations, MCP, sweep, HTTP, MCP Apps, Slack
  config.ts              the app (defineConfig): stores, timers, effects, verify
  wiring.ts              ports, providers, shared singletons (env-driven)
  flows/<name>/flow.ts   durable flows (generate, refine, remap, run-workflow, ...)
  http/                  router, auth, SSE, static serving (web, authoring, locales)
  services/              access control, dashboards, governance, publish, hydrate, ...
  store/                 Postgres access, migrations, content store
  planner/ compose/      GenuiPlanner over loom-ui, prompts and validation
  authoring/             the authoring surface over loom-ui Experiences
  slack/ mcp/            the Slack bot and the MCP Apps server
  loom.gen.ts            generated flow registration (pnpm gen)
bin/                     mcp-stdio.mjs, mcp-app-preview.mjs, slack-preview.mjs
test/                    integration harnesses and *.itest.ts
```

```sh
pnpm --filter @genui/server dev    # tsx watch app/main.ts
pnpm --filter @genui/server start  # tsx app/main.ts
pnpm --filter @genui/server test   # unit; integration is `pnpm test:integration` at the repo root
pnpm gen                           # regenerate app/loom.gen.ts after adding flows
pnpm loom:doctor                   # pre-flight; census / recover also available (see operations.md)
```

## The request path: compose, refine, repair (6.1, Part H)

Generation, refinement and head repair run through `GenuiPlanner` (`app/planner/`), loom-ui's `Planner` implemented over genUI's prompts and validation. Each is a thin flow around one planner call, and **each planner call is one `ctx.decide`**: every model call, tool sample and sandbox proof runs inside it, so a replayed execution calls no model and no tool.

```
generate   route → run-workflow → generate-dashboard → GenuiPlanner.composeDashboard (one decision)
                 → fold ops onto genesis, seal, EXPERIENCE_COMPOSED → writeCheckpoint (kind "generate")
refine     route → deterministicRefine (no model) → applyLayoutOps
                 or run-workflow → refine-dashboard → GenuiPlanner.reviseDashboard (one decision)
                 → fold the prompt op onto the head, seal, EXPERIENCE_COMPOSED → writeCheckpoint (kind "prompt")
repair     hydrate (owner/editor, head) → repair-experience → reviseForDrift (one decision)
                 → fold (re-pins + repair), seal, EXPERIENCE_COMPOSED → writeCheckpoint (kind "repair")
```

- **Token usage** is recorded per dashboard from `PlanReport.usage` (`store.addTokenUsage`); the generation outcome (clean / retried / partial / failed) is genUI's policy over the planner's trace.
- **`EXPERIENCE_COMPOSED` is emitted inside the execution.** Its `ref.__loomContent` equals the address `putExperience` / `putVersion` writes for the same sealed Experience, so the event needs no store call (asserted in each flow's test, and against the content store in `dashboards-experience.itest.ts`). `versionHash` is key-order independent but a content address is not (`encodeValue` is a plain `JSON.stringify`, and the flow's output comes back from the event log's JSONB with every record's keys reordered); loom-ui therefore stores canonical bytes (`putExperience`) and `seal` returns canonical key order (G19), so the ref `foldAndRecord` computes and the bytes `putVersion` stores agree whatever order the keys arrived in. A blob stored before G19 keeps its old ref (`getExperience` reads any key order, and `experience_versions` keeps first-writer `content_ref`); nothing compares a recorded ref against a recomputed one.
- **The planner's calls run AS the calling flow.** The model calls, tool samples and sandbox proofs go through the `ctx.decide` scope (`scopeInvoker`, loom L30), which stamps the deciding execution's real `workflowId` and its full principal (actor and delegation token included), so `capabilities/authz.ts` applies that flow's row with no special case, a narrower conferred delegation binds a planner call too, and the read path (`workflowId: "transient"`) stays as narrow as it was. See `capabilities/grants.ts`.
- **There is no legacy refine loop any more** (6.3 D1b). The `refine-dashboard` flow only revises a head that has an Experience; `repair-manifest` and `hydrate-blueprint` (with `hydrate/transient.ts`) are deleted. `remap-component` stays: the dashboard remap and the authoring hydrate both run it.

## Dashboard storage (6.1)

A dashboard checkpoint is a sealed loom-ui **Experience**, and since 6.3 D1b it is written in **that format only**. The legacy `public_layout` / `private_manifest` columns no longer exist (dropped in 6.3 X1) and nothing reads them: no lazy conversion, no legacy fallback, no dual-write.

### Tables (`app/store/migrate.ts`, additive, run at boot)

| Table / column | What it holds |
|---|---|
| `app.content_blobs(address PK, bytes, size)` | Content-addressed bytes: sealed Experiences and QuickJS reshape scripts. |
| `app.experience_versions(version_hash PK, dashboard_id, content_ref → content_blobs)` | Maps a version to its blob. `dashboard_id` is advisory (first writer wins); authorise through the checkpoint's dashboard, never this column. |
| `app.checkpoints.version_hash` → `experience_versions` | The version this checkpoint is. `NULL` marks an archived checkpoint (the viewer routes answer 410). |
| `app.checkpoints.fields` | The dashboard fields beside the Experience: `title`, `timeRange`, the filter catalogue, and the view kinds. |
| `app.checkpoints.editor_label` | The editor-only words behind a neutral `label` (a generate prompt or a refine instruction). See *Provider privacy*. |
| `app.share_recipients(dashboard_id, user_id, token)` | Who opened the dashboard through which share link. This is the live-event audience. |
| `app.experience_refs(version_hash, blob_address)` | Every blob a version needs: its own bytes and each QuickJS script its providers name. Drives retention. |
| `app.schema_migrations` | Runs of one-off data migrations (Part G). |

### Content store
`TieredContentStore` is memory in front of Postgres (`PgContentStore`). A put writes the durable tier first; a get fills memory on a miss. With Postgres attached, the memory tier is an O(1) LRU cache bounded by entries (10 000) and bytes (64 MiB); both bounds are configurable. With nothing attached (tests, the offline harness), memory is the store and never evicts. Two stores exist: `experienceBlobs` (Experiences) and `wiring.scripts` (the sandbox reads a provider's `scriptRef` from here, so a repaired script survives a restart).

Every process that reads or writes checkpoints calls `attachDurableContent()` once, after the migration. That includes `main.ts`, `scripts/boot-tools.ts` and the in-process test harnesses. Without it, a version written elsewhere is unreadable, and one written here cannot be recorded (`experience_versions` FK-references the blob).

### The pre-6.3 boot guard
`app/main.ts` refuses, before any migration or listener, a database that still holds the removed legacy
model (exit 1, nothing changed). What it checks, the exact message and what an operator does are in
[docs/operations.md](../../docs/operations.md#the-pre-63-boot-guard); the history of the drop is there
too. `app.checkpoints.version_hash IS NULL` now only means an archived checkpoint, which the viewer
routes answer with 410.

### Retention
Deleting a dashboard runs as one transaction:
1. The dashboard's checkpoints, shares and snapshots go by cascade.
2. Its Experience versions that no remaining checkpoint references are deleted.
3. The blobs those versions named are deleted when nothing references them any more (`app.experience_refs`).

Forks and restores on other dashboards that share a hash or a script keep them. So a deleted dashboard's private generate prompt (inside `intent.objective`) leaves the store.

The references are recorded on every version write, including the migration's `persistConversion`. A version row and its references commit together.

**Backfill.** Older rows get their references at boot, visited once each (`refs_recorded_at`). A missing script is skipped; the version's other blobs stay protected.

**Races.**
- A checkpoint write that fails after putting its version (the dashboard deleted meanwhile, a concurrent writer) collects that version again, reference-aware. A write whose script reference a racing deletion removed answers 404 "dashboard not found".
- A boot and hourly sweep collects the versions of deleted dashboards that no checkpoint references (left by a crash between the two steps).
- A delete that loses a foreign-key race to a fork retries once, then answers 409.
- A fork whose source was deleted underneath it answers 404, but only once a fresh read confirms the source is gone.

`PgContentStore.delete` keeps any blob that is still referenced.

### Lineage
- A writer with new artifacts (generate, refine, remap, variant) diffs them against the head's Experience, so the new version's `parents` is the head.
- Edits are loom-ui Operations admitted through `interpretAction`. `PATCH /layout` accepts loom-ui `Operation`s ONLY (6.3 D1b): the old `{ op: "move" | "resize" | "configure" | "remove", componentId, ... }` spelling is refused with 422, and anything that does not parse as an `Operation` is a 400. Nothing is written for either.
- A retitle stores `{key: text, fallback: text}`, so it re-keys its translations.
- restore re-seals the source with `parents: [head]`; publish shares the head's version; a fork starts a new lineage.

### What the GET wire carries (`GET /api/dashboards/:id`, `?checkpointId=`)
- **Carried:** `meta` and `access` (the wire carries no `layout` any more, 6.3 D1a). For a checkpoint with an Experience it adds:
  - `blueprint`: compiled for the viewer's locale and titled with the dashboard's own title, never the generate prompt;
  - `inventory`: the keyed handle inventory;
  - `dashboard`: the dashboard fields.
- **Other routes:** `?checkpointId=` previews a checkpoint of THIS dashboard (404 otherwise). The shared, public-page and experiment-serve responses carry the same three fields.
- **Never leaves the server:** providers, tool names, arguments, schema pins, scripts or their refs, the `executionGraph`, the generate prompt on the wire, and a stored filter whose value is a node template.

### Provider privacy (user rulings)
- **The one provider-bearing exemption** is the developer view (`GET /authoring`) and its remap (`POST /components/:id/remap`). Both need edit rights (`canEdit`: the owner or a live edit share). A viewer (a review or snapshot share) or a stranger gets 403, no session gets 401, and the public plane has no such route.
- **Fork needs edit rights.**
- **Generic text for viewers.**
  - Stored neutrally: checkpoint labels, chat lines, notifications and live SSE frames name no tool.
  - Owner and editors only: the generate prompt, a refine instruction, and the agent's reply to either.
  - A viewer reads neutral text instead ("Generated dashboard", "Refined dashboard", "Updated the dashboard"). These are catalogue strings from `@genui/shared` `neutral-text`.
  - Rows written before the ruling are redacted on the way out (`services/viewerText.ts`).
- **Live SSE frames** reach only the dashboard's audience: the owner, plus each user who opened it through a still-live share link, at that user's most privileged link. A region-refused snapshot token grants nothing.
- **Known limits, by ruling:**
  - Tool-catalogue notifications name tools; they describe the catalogue every signed-in user can list.
  - An analyst answer is model prose over the viewer's own question.
- `test/provider-privacy.itest.ts` scans every viewer-facing response for provider content.

### `/api/hydrate` → `serveHandles` (`app/hydrate/split.ts`)
The request body is unchanged. `requestsOf` maps the wire onto handle requests, and genUI's argument hook injects `__user` and the tool's declared locale context:
- **Decision 8:** one batch is one pass, capped at `CALLS_PER_BATCH = 4` concurrent calls; an upstream step shared by two providers is called once per pass (memo).
- **Decision 19:** a picked window maps onto every overridable argument whose DECLARED value is a relative-time token, whatever it is called; granularity adapts from the window's span. A blank widget filter drops that param for the widget, so the baked default applies. A same-named dashboard or widget param beats the window.
- **Decision 18:** a widget whose template reads an absent upstream row is `EMPTY` on the wire and draws "No data". It is never an error and never repaired. A wrong template path stays an error.
- **Result mapping:** `ready` → `SUCCESS` (`REPAIRED` when repaired in this pass), `empty` → `EMPTY`, `stale`/`error` → `ERROR`. An `ERROR` carries the PUBLIC finding code as `errorCode`, and `error` is genUI's catalogue text for that code, rendered in the reader's language (`@genui/shared` hydration-errors). A drift waiting for repair reads "This widget's data is temporarily unavailable". The web and TUI frames render the code through their own catalogues. Full findings go to the server log, deduped.

### Repair (Decision 12)
A load repairs durably only when the **head** is loaded by the **owner or an editor** (the owner, or a live edit share). The decision is made in one place, `repairsOnLoad(access, isHead)` in `services/hydrateTarget.ts`. It uses the caller's resolved access, never which field carried a share token. Such a load runs with `inputDrift: "report"` and `captureSample: true`.

Every other load runs with `report-and-proceed` and writes nothing: no repair checkpoint and no `drift_repaired` notification. That covers a checkpoint preview, any review or snapshot share (token in the body or the header), a public page (even when its published checkpoint is the head), and any other viewer.

On the head:
- **Input drift** is repaired with `remapOperation` (a mechanical re-pin, no model).
- **Output drift** goes to the `repair-experience` flow: `output-contract-drift`, and a reshaping that failed on the tool's output (loom-ui G11 reports it as a drift record carrying its raw sample), except the output ceiling (`limit-output`: re-authoring a correct script cannot fix a size limit). One `ctx.decide` around `reviseForDrift` over `GenuiPlanner` authors a QuickJS script per drifted handle from **that handle's own** sample (the terminal step's, so a dependent widget repairs too), proves it, and returns one `prompt` operation whose materialized primitives are `remapProvider`s. A reshape failure no output caused (a wall-clock limit, a missing script) is not drift and is not repaired.

The re-pins and the repair fold into ONE new version of the head, written as a `repair` checkpoint whose parent is the stale version. `EXPERIENCE_COMPOSED` for that version is emitted inside the `repair-experience` execution, and its ref is the address the checkpoint's version is stored under. The handles are served again and answered `REPAIRED`. The owner gets a `drift_repaired` notification and chat line, both with no tool names. Concurrent loads of the same drifting head share one repair (a single flight per dashboard and head): one model spend and one repair checkpoint, and every waiting load is served the repaired handles. A waiting load whose own drifted handles the leader did not cover (split per-widget loads) re-runs once against the repaired head, so its handles get their own repair. A write that still loses to another writer (409), or a blocked projection (422), serves what the load already has. A legacy row (`version_hash IS NULL`) takes the pre-6.1 hydrate under the same rule. For a viewer it runs no repair flow at all (no model spend) and answers a drifted widget `ERROR` while it waits for a repair. It repairs, and persists the repair, only for a `repairsOnLoad` caller.
