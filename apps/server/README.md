# server

A Loom app scaffolded with `create-loom-app`, following the folder convention:

```
app/
  flows/<name>/flow.ts   your flows (add with: loom new flow <name>)
  tools/<name>.ts        tools     (loom new tool <name>)
  agents/<name>.ts       agents    (loom new agent <name>)
  skills/<name>.ts       skills    (loom new skill <name>)
  schedules/<name>.ts    schedules (loom new schedule <name>)
  memories/<name>.ts     memories  (loom new memory <name>)
  projections/<name>.ts  projections (loom new projection <name>)
  middleware.ts          cross-cutting effect middleware
  config.ts              the app (defineConfig)
  loom.gen.ts            generated flow registration (pnpm gen)
```

```sh
pnpm install
pnpm start   # run the flow once
pnpm test    # run the eval
pnpm gen     # regenerate app/loom.gen.ts after adding flows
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

A dashboard checkpoint is a sealed loom-ui **Experience**, and since 6.3 D1b it is written in **that format only**. The legacy `public_layout` / `private_manifest` columns are no longer written (new rows leave them `NULL`; `migrate.ts` made them nullable) and nothing reads them: no lazy conversion, no legacy fallback, no dual-write. The columns themselves are dropped by the later drop migration (X1).

### Tables (`app/store/migrate.ts`, additive, run at boot)

| Table / column | What it holds |
|---|---|
| `app.content_blobs(address PK, bytes, size)` | Content-addressed bytes: sealed Experiences and QuickJS reshape scripts. |
| `app.experience_versions(version_hash PK, dashboard_id, content_ref → content_blobs)` | Maps a version to its blob. `dashboard_id` is advisory (first writer wins); authorise through the checkpoint's dashboard, never this column. |
| `app.checkpoints.version_hash` → `experience_versions` | The version this checkpoint is. **`NULL` marks an unconverted legacy row**, which the boot guard refuses to start on unless it is archived (below). |
| `app.checkpoints.fields` | The dashboard fields beside the Experience: `title`, `timeRange`, the filter catalogue, and the view kinds. |
| `app.checkpoints.editor_label` | The editor-only words behind a neutral `label` (a generate prompt or a refine instruction). See *Provider privacy*. |
| `app.share_recipients(dashboard_id, user_id, token)` | Who opened the dashboard through which share link. This is the live-event audience. |
| `app.experience_refs(version_hash, blob_address)` | Every blob a version needs: its own bytes and each QuickJS script its providers name. Drives retention. |
| `app.schema_migrations` | Runs of one-off data migrations (Part G). |

### Content store
`TieredContentStore` is memory in front of Postgres (`PgContentStore`). A put writes the durable tier first; a get fills memory on a miss. With Postgres attached, the memory tier is an O(1) LRU cache bounded by entries (10 000) and bytes (64 MiB); both bounds are configurable. With nothing attached (tests, the offline harness), memory is the store and never evicts. Two stores exist: `experienceBlobs` (Experiences) and `wiring.scripts` (the sandbox reads a provider's `scriptRef` from here, so a repaired script survives a restart).

Every process that reads or writes checkpoints calls `attachDurableContent()` once, after the migration. That includes `main.ts`, `scripts/boot-tools.ts` and the in-process test harnesses. Without it, a version written elsewhere is unreadable, and one written here cannot be recorded (`experience_versions` FK-references the blob).

### Unconverted rows and the boot guard (`version_hash IS NULL`)
The server does **not** convert an old row on the fly (6.3 D1b): a checkpoint is either converted or it is not servable. So `app/main.ts` runs `assertSchemaGeneration` (`app/store/schemaGeneration.ts`) right after the schema migrations and before anything listens:
- **Any unconverted checkpoint** (no `version_hash`, or a version with no `fields`) that is not archived makes the server **refuse to start**: exit 1, a loud message naming the first ten rows and the fix (`migrate:dashboards -- --dry-run`, then `--confirm-live`; `migrate:status` lists what still blocks; a row that cannot convert is covered by a signed waiver, below). The guard runs right after the additive schema migrations and before the retention sweep, so a refused start changes no dashboard row or version and deletes no blob. This is deliberate (ruling U-S): booting and answering 410 for an unconverted dashboard would turn a migration nobody ran into a quiet outage of the end-user surface.
- **An archived row** does not block. A version-less checkpoint counts as archived in exactly two ways: (a) a REAL drop-migration archive row, i.e. a `checkpoint-archive` row in `app.legacy_archive` with a non-null `waiver` and a `payload_sha256` that matches its `payload`; or (b) a VALID SIGNED `checkpoint-archive` WAIVER supplied at boot: `GENUI_WAIVE_FILE=<waivers.json> GENUI_OPERATOR=<you>` (and `GENUI_ALLOWED_SIGNERS=<file>`, default `ops/waiver-allowed-signers`), verified by the same code `migrate:status` uses (an approver's `ssh-keygen -Y verify` signature, signer is not the operator, `contentSha256` equal to the live row's digest). Without (b) the cycle never closes: the drop migration requires this guard's marker, and the archive row only exists after the drop. A void, stale, unsigned, operator-signed or wrong-kind waiver does not count; a row `migrate:dashboards` would convert, and a version with no fields, are never waivable. A row covered this way serves 410 until the drop migration archives it. Every viewer route (public page and its hydrate, shared view, A2UI, experiments, MCP App, codegen, hydrate) answers **410 `{ "archived": true }`**, never a 500, and nothing of the legacy columns; the studio shows the archived notice; restore/fork of it and every write on an archived head are 410 too. The owner's detail GET answers 200 without a wire so the history stays navigable.
- **A pass** records `2026-10-schema-generation-6.3` in `app.schema_migrations` (the drop migration requires it: proof a 6.3 server has run against this database). A fresh database passes.
- It fails **closed**: a guard that cannot read the table is a refusal too.

The shared dev/test database is also the one the e2e server boots on, so an itest that creates an unconverted row on purpose (`migrate-dashboards.itest.ts`, the archived describe in `dashboards-experience.itest.ts`) removes it again before it ends.

### Migrating stored dashboards (`app/store/migrations/2026-09-23-dashboards-experience.ts`)
A one-off, versioned, idempotent script converts every legacy checkpoint (`version_hash IS NULL`) into a sealed Experience. It runs `convertLegacyRow` and `persistConversion` (the dashboard path no longer has its own copy: the lazy conversion was deleted in 6.3 D1b) and still applies the reverse check; the readiness tooling (V1) lifts that check. Node ids are preserved, templates rewritten, cross-handle dependencies inlined. `intent` is synthesized from the dashboard's generate prompt, else the row's own title (as the lazy path did). Each dashboard converts parents first, and each child is parented on the hash its parent row already has (never a re-derived one).

```
pnpm --filter @genui/server migrate:dashboards -- --dry-run      [--database-url URL] [--report out.json]
pnpm --filter @genui/server migrate:dashboards -- --confirm-live [--database-url URL] [--report out.json]
```

Before a live run:
- **Take a backup or snapshot** of the database. The run is idempotent and per-dashboard transactional, but a snapshot is the only rollback for a conversion you decide you did not want.
- Run `--dry-run` on a **restored copy** of production first. The dry run does everything the live run does except write: its report is what the live run will produce.
- Only **one run at a time** (dry or live): a run takes a Postgres session advisory lock (`pg_try_advisory_lock(7302309231)`, on a dedicated connection held for the whole run) and a second one exits 2 with a message instead of racing it. The lock connection is probed before every dashboard: if it dies (the lock is then released silently), the run aborts with a partial report and exit 1 rather than continuing unlocked.

`--database-url` defaults to `DATABASE_URL_LOOM`. The CLI accepts only `--dry-run`, `--confirm-live`, `--database-url URL` and `--report FILE`. Anything else (a typo such as `--databse-url`, a stray positional, the `--database-url=URL` form, a value-flag given twice, `--dry-run` with `--confirm-live`) is refused with exit 2, so a mistyped target can never fall back to the environment. A missing, empty, or `--`-prefixed value for `--database-url` and `--report` is refused the same way. It prints the redacted target (`host:port/db`, and whether it came from the flag or the environment) before it starts; a URL that is not `postgres://`/`postgresql://` with a host prints `(not echoed)`. `--report` is checked writable before the run and rewritten atomically (temp file, then rename) as the run progresses, and once more if the run crashes (`partial`/`aborted`/`error` fields), so a crash leaves a partial report.

Exit codes: `0` clean; `1` any row `failed` or `rolled-back` (dry run included), or the run crashed or lost its lock connection; `2` refused before running (bad arguments, unwritable report, another run holds the lock).

A dashboard whose **COMMIT fails** counts as `failed` (its converted rows show `rolled-back`). If the connection died *during* the COMMIT the server may have committed, so the report says the dashboard **"may have been rolled back"**: the outcome is ambiguous. A re-run is idempotent (it reads only rows that are still legacy) and settles it.

`app.schema_migrations` means "this migration completed": the live run records itself **only when `failed === 0` and `rolledBack === 0`**. A run that leaves refused, not-dual-writable or failed rows is not recorded (its report is the `--report` file); the verify step below is the source of truth. A run without `--dry-run` or `--confirm-live` is refused (exit 2). User-registered widgets are loaded from the migration's own database before it starts, so a user-component checkpoint converts from the CLI as it does in the server.

Lock impact while the app is serving: **one transaction per dashboard**, never per batch. A lock is held for one dashboard's rows (a handful of inserts), well under the server's 15s `statement_timeout`. Two migration runs cannot race (the advisory lock); a dashboard whose transaction fails rolls back (`failed`, exit 1) and a re-run converts it. The scans for `version_hash IS NULL` are sequential; that is acceptable at current table sizes, so no index (and no schema migration) is added for them. Dashboards are read a page of ids at a time (keyset on `dashboard_id`) and each dashboard's rows, known hashes and generate prompt are read when it is processed, so memory does not grow with the table.

The report (`--report`; the live run also stores it, without the clean rows, in `app.schema_migrations.report`). Each row has a `status`:
- `converted` / `would-convert` (dry run): re-pointed at (or would get) its `versionHash`.
- `skipped`: the dashboard path converted the row while the run was in flight (`versionHash` is the hash the row actually has, and its children are parented on it; the run's own conversion is rolled back, no orphan version is left), or the row/dashboard was deleted mid-run (`skipReason`).
- `refused`: the converter refuses the row (e.g. `schema-unpinned`: a pin is never invented). It stays legacy.
- `not-dual-writable`: the row converts forward but its Experience cannot project back onto the legacy columns (any blocking reverse finding: `dependency-not-projected`, `shared-handle-type-mismatch`, `unprojectable-reshaper`, ...). Every later dual-written edit would 422, so, exactly like the dashboard path, the row is **not converted** and stays legacy. Reported with the reverse finding codes.
- `failed`: a **thrown** (transient) error (`convert-threw`, deadlock, timeout, FK race). The whole dashboard rolls back (its earlier rows show `rolled-back`, its later rows `not-attempted`), so a re-run converts it in order.
- `unresolved-template` (a finding, not a status): a template reads a step that does not exist. The row still converts (hydration reports it per load); this surfaces a latent bug.

Counters: `scanned` (rows read), `converted`, `wouldConvert`, `skipped`, `failed` (refused + not-dual-writable + thrown; **the CLI exits 1 while it is non-zero**, dry run included), `notDualWritable` (a subset of `failed`), `rolledBack`, `parentUnconverted`.

**A refused or not-dual-writable row does not block its dashboard**: its later rows still convert, without that parent, and are flagged `parentUnconverted: true` (they get a version with no parent). **A re-run does not re-parent them**: their versions are already written, and only the still-legacy row is read again. A thrown failure is different: nothing of that dashboard was written, so the re-run produces the correct chain.

Verify after the live run:

```sql
SELECT count(*) FROM app.checkpoints WHERE version_hash IS NULL;
```

It reads 0 once every row has converted. A non-zero count is exactly the refused, not-dual-writable and failed rows in the report.

Order: run this migration **before** the first 6.3 server boots against a database (the boot guard refuses to start while any row is unconverted). The old `public_layout` and `private_manifest` columns are **not** dropped here: the later drop migration removes them.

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
