# `app/authoring/` — the authoring Blueprint ↔ Experience bridge (6.2 / A1)

**Pure, beside the old code, no runtime caller.** The authoring tree `Blueprint`
(`@genui/shared` `blueprint.ts`) and loom-ui's `Experience` describe the same thing; this
directory converts between them so the store (A2), the rehash migration (A3) and the flip (A4b)
share ONE mapping. Nothing here touches a store, a service or a route, and nothing is deleted.

| File | What it does |
|---|---|
| `catalog.ts` | `authoringCatalogFor(owner)`: the dashboard catalogue with every `binding` **optional** (a draft is legitimately unbound). |
| `forward.ts` | `blueprintToExperience(bp, ctx)` and `opToOperations(op, state)`. Never throw: findings. |
| `reverse.ts` | `experienceToBlueprint` — the **proof and tests only**, never a runtime reader. |
| `roundtrip.ts` | `canonBlueprint`, `proveIdentity(bp, ctx, readScript?)`: F, then R, then the comparison. |
| `nodes.ts`, `provider.ts`, `text.ts` | tree / props, provider, message mapping. |
| `orderKeys.ts` | the per-family order-key remap (plan 4.5). |
| `intent.ts` | `synthesizeIntent(title)`, `familyRootTitle(...)`. |
| `fixtures.test-support.ts` | the golden corpus (every stored-row shape) built with the OLD reducer. |

## Mapping

- `kind:"widget"` → `"semantic"`; `component{name,version}` → `type`/`typeVersion`;
  `binding.opaqueHandle` → `binding.handle`; `ProviderSpec.opaqueHandle` → `handle`.
- `props.title` (a `MessageLike`) → the node's **label** (`LocalizedText`); a bare string is
  `key = text`. A prop the catalogue declares as display text (`text`) is converted the same way.
  Every other prop is carried verbatim.
- Old ops → loom-ui ops, **not** one-to-one: `setProps{title,…}` is `setLabel` + `setProps`;
  `remapProvider` is expressed by reconciliation (below); an op that makes a version but changes
  nothing is an empty `prompt` (a lineage event with no content); a `prompt` that folds to its own base
  makes no version and converts to no op. Replay converted ops with `{ legacyBind: true }`
  (recorded history may bind an undeclared handle; new writes stay strict).
- Providers: the reshaper is chosen by `scriptRef` emptiness (the old runtime's rule). Inline
  QuickJS source → `QuickJS` + `contentAddress(source)` (the source is returned in `scripts` for
  the content store). `{JSONPath,""}` → `Named "<terminal tool>|<widget type>"`, where the terminal
  tool is the last step of the old interpreter's topo order and the type is the type of the widget(s)
  binding the handle (`metric_card` when none, as the old default). `outputShapeHash === ""` →
  `outputCheck:"contract"`.
- **Reconciliation.** The built-in key depends on which widget binds the handle, so an op that
  changes the binders (insert / remove / bind) is followed by the `remapProvider`s that keep the
  replayed Experience equal to `blueprintToExperience` of the result. This is why
  `opToOperations` takes the **state** the op was recorded against.
- Floor: the Experience gets `{types: []}`; the old `{minSdkVersion, components}` is returned
  verbatim as `sidecar.vocabularyFloor` (U7). Intent: `{objective: lineage title, source:"user"}`.
- `experienceId` is passed in (the OWNING lineage id, U5), not read from the stored `blueprintId`.

## Findings (nothing is dropped silently)

A result with an `error` finding is outside the identity guarantee; callers gate on
`blockingFindings`. Authoring codes: `malformed-blueprint`, `unknown-type`, `unknown-type-version`,
`undeclared-prop` (the prop is **kept**), `invalid-text` (empty / unreadable title or text; kept as a
prop), `message-params-unsupported` (U4; `acceptParamLoss` downgrades it to the warn
`message-params-dropped` and lists the params in `droppedParams`), `order-key-invalid` (no remap),
`schema-unpinned` (the provider is omitted; a pin is never invented), `provider-handle-mismatch`,
`ambiguous-reshaper-type`, `no-builtin-reshaper` (only once a widget binds the handle),
`no-terminal-step`, `invalid-provider`, `invalid-experience`, `tree-too-deep`, `old-op-failed`,
`convert-failed`; warns `reshaping-engine-normalized`, `noop-operation`.

## Round-trip differences — the CLOSED list

For a conversion with **no error finding**, `R(F(B))` equals `B` except for exactly these
(`canonBlueprint` applies them to both sides; anything else is a failure, never a silent diff):

1. The renames above (invertible, lossless).
2. Messages: a bare string ≡ `key = text`; a localized value whose `key === defaultMessage` comes
   back as the bare string. `params` never survive (refused, or accepted and listed).
3. Sibling arrays are compared in RENDER order: sorted by (order key, node id), as loom-ui
   compiles them. A tie whose stored array order is not id order is NOT normalised away: the
   forward pass reports the error finding `tied-order-reorders` (the old preview drew array
   order, loom-ui draws id order), so such a layout is refused rather than carried. Siblings
   stored out of KEY order (no tie) are refused the same way with `sibling-order-reorders`
   (the old fold key-sorts, so only a hand-built blueprint has that shape).
4. `reshaping.engine` is the meaning the runtime gave it (`scriptRef` non-empty ⇒ `QuickJS`,
   empty ⇒ `JSONPath`); the Named key and the content address are derived data, and the script
   BYTES are compared (the migration reads them back from the content store).
5. `vocabularyFloor` → `{types: []}`, the old value in the sidecar (compared there).
6. Order keys: identity, or through the family remap (compared through it).
7. Added fields: `intent`, the corrected `experienceId`, the `sha256:` hash and the new `parents`.

Behaviour that is NOT in the canonical form but does differ, by design: template whitespace (`{{ steps.x.output }}`) is carried
verbatim; loom-ui's checks read the strict form.

### What the proof does NOT cover

`proveIdentity` compares `layout` and `providers` (and the script bytes). The reverse projection
rebuilds `blueprintId`, `parents` and `vocabularyFloor` from the forward sidecar, so comparing
those planes proves nothing, and the floor is not part of the Experience hash. Consequently old to
new is MANY-TO-ONE: two versions that differ only in `vocabularyFloor`, or only in a bare
`"Revenue"` versus `{key: "Revenue", defaultMessage: "Revenue"}` (which render identically),
produce the same new `versionHash`. A migration must detect a colliding new hash itself, and keep
the sidecar (floor) beside the row.

## Tests

`forward.test.ts` — the golden corpus (28 scenarios) per version AND per op record;
`property.test.ts` — fast-check over random histories (round trip + replay identity, with
non-vacuity assertions); `units.test.ts` — catalogue, order keys, intent, provider, messages.

## The store and services (6.2 / A2) — beside the old ones, not routed to

| File | What it does |
|---|---|
| `store/authoringVersions.ts` | Sealed authoring Experiences in `app.authoring_versions` (+ `app.authoring_version_refs`), NOT `experience_versions` (the dashboard orphan sweep would reap them). `lineage_id` is the `experienceId`, which is inside the hash. Also `authoringReady()` (the migrate-before-serve boot guard) and `recordLegacySidecar` (`app.authoring_hash_map`). |
| `store/blueprintLineage.ts` | Lineage / operation accessors over the SAME tables as the old store (they hold hashes only); `op` is a loom-ui `Operation`; every accessor takes the `db` so a version, an op and the head move share one transaction. |
| `services/authoringStore.ts` | The storage seam (`AuthoringStore`) and its Postgres implementation. Every write is ONE `land`: versions + refs + lineage + operations + head compare-and-set commit together, the bytes of a failed landing are deleted again (reference-aware). |
| `services/authoringBlueprints.ts` | create / `applyOp` (loom-ui `applyAt`) / `landRefinement` / fork / scrub / rebase / merge (`mergeExperiences`) / graph. `createAuthoringService(deps)` is pure logic over the seam; the production instance reduces through the `apply-authoring-operation` flow (event-log tenet). |
| `flows/apply-authoring-operation` | The `apply`-based runner (granted nothing; never forwards `allowDeclassify`). |

Rules worth knowing:

- **Every version is stamped `experienceId = lineage.id`** (U5). loom-ui's `apply` keeps the base's id, so a fork's first edit would otherwise be filed under the parent and its scrub would disagree with its stored hashes. Scrub applies the same override.
- **Retention.** `collectUnreferenced` and `PgContentStore.delete` both consult `authoring_version_refs`/`authoring_versions.content_ref`: a QuickJS script is content-addressed and may be shared by a dashboard and a blueprint. Two regressions in `test/authoring-store.itest.ts`.
- **Scrub / rebase replay recorded history with `legacyBind`**; new writes are strict.
- **A rebase conflict lands nothing** (the old service left a half lineage); the failing seq is returned.
- **Fork barriers must be in the parent's history** (its own version or an ancestor).
- **Not enforced here, for the A4b routes:** ownership of `ontoVersion` / merge operands / `atVersion` of a *foreign* lineage. `getAuthoringSummary(hash).lineageId` now makes that check one lookup.
- **`authoring_hash_map.new_hash` is NOT unique.** Old to new is many-to-one (see above); `recordLegacySidecar` returns the other old hashes already on a new hash so the migration can report the collision.

## The rehash migration (6.2 / A3) — `pnpm --filter @genui/server migrate:authoring`

`store/migrations/2026-10-authoring-experience.ts` (+ `authoringPlan.ts`, `authoringCarry.ts`,
`authoringCli.ts`) turns every `v_<40 hex>` authoring version into a sealed `sha256:` Experience and
rewrites every pointer to it. **Dry run is the default**; `--confirm-live` is the only mode that writes;
`--verify` re-runs scrub on the new hashes (op chain included) and prints `convertedAll`. A lineage that does not replay (a
shared-old-hash loser, a broken op chain) **blocks the 6.3 drop**: `convertedAll` stays false until an operator resolves it. An unproven
version holding an approved approval or a still-counting promotion is reported in `unprovenWithAuthority`. The dry run lists
shared-old-hash loser lineages in a section of their own. One process at a time (advisory lock),
idempotent, no drop (verify-then-drop is 6.3; `blueprint_versions` stays, read-only).

**Exit codes** (`--help` prints them): `0` clean · `1` needs a look and nothing was committed (a dry run with quarantined lineages,
unconvertible versions, shared-old-hash losers or replay mismatches is the gate; `--verify` not `convertedAll`) or the run aborted ·
`2` refused before running (bad args, unwritable report, lock held) · `3` a **live** run committed but left lineages that need review
(shared-old-hash losers, replay mismatch).

| Phase | What | Transaction |
|---|---|---|
| 0 | additive DDL (`AUTHORING_REHASH_DDL`) | a dry run creates it inside its own transaction and rolls back |
| 1 | per version, parents first: forward-convert, put the QuickJS scripts, **read them back from the content store**, run `proveIdentity` against those bytes, recompute the OLD address (tamper check), validate against the authoring catalogue, seal, store, record sidecar + proof | one per version |
| 1.5 | per lineage, in memory: convert every op, replay `F(genesis)` + ops with `legacyBind` and compare each step to the stored result hash (scrub's `matchesStored`) | none |
| 2 | rewrite ops / lineages / reports / approvals / promotions; carry authority by the rule below; census; record `schema_migrations` | ONE, tables locked |

A **dry run executes the same code** inside one outer transaction (a savepoint per version) and rolls it
back, so its report is what a live run produces and it writes nothing.

### The carry rule (authority never crosses on anything but a proof)

An **approved** approval is carried onto the new hash only if ALL hold, else it becomes `superseded` (history kept, pointers follow):
(1) its version is `proven` (no blocking finding, no difference, the old address recomputes, the sidecar reads back, catalogue validation clean);
(2) its lineage replays (Phase 1.5); (3) its report exists and is about that version;
(4) **if its new hash is shared by other old versions (a collision), EVERY member was approved AND proven, else NONE is carried.**
A *pending* approval is always superseded (U3); a *rejected* one stays rejected. A promotion is carried only if its version is proven,
its lineage replays, the collision group agrees, the approval it cites was carried AND is about the promotion's own version;
otherwise the row is kept and marked `migration_status = 'uncarried'` (`getProduction` ignores it: nothing is in production, and
`rollback` refuses to target it; a rollback also needs its cited approval to still be `approved` for that version). An approval or
promotion naming a version that is not in the hash map (dangling) is superseded / marked uncarried, with an audit row. Each carried / not carried approval and
promotion has a row in `app.authoring_migration_audit` (carried rows name the proof digest).

A version with a blocking finding (`tied-order-reorders`, `sibling-order-reorders`, `message-params-unsupported`, `undeclared-prop`,
`unknown-type`, `old-hash-mismatch`, ...) is **still migrated** (content preserved) and reported as unproven; it carries nothing.

### Collisions

Old to new is many-to-one (the floor is not in the hash; a bare title equals a keyed one). `authoring_hash_map.new_hash` is not unique.
The report's `collisions` are re-derived from the table with `GROUP BY new_hash HAVING count(*) > 1` after Phase 2, never from a counter.

### Added schema (all `IF NOT EXISTS`, none rewrites a row)

`authoring_hash_map` += `proven`, `proof_digest`, `proof`, `migration_id`; `authoring_order_key_map(family_id, old_key, new_key)`;
`authoring_report_map(old_report, new_report, ...)`; `authoring_migration_audit(id, kind, subject_id, old, new, migration_id)`
(APPEND-ONLY per run: the id carries `run_id`, a clash does nothing, so a re-run never overwrites earlier evidence);
`blueprint_promotions.migration_status`.

### Lineages it does not migrate

A lineage already in the new world (a `sha256:` genesis) is skipped, never quarantined. A lineage with an unconvertible version, a
missing/unconverted referenced version, an unconvertible op or an unrepresentable order-key family is **quarantined**: left legacy,
audited, and `schema_migrations` is NOT recorded (the boot guard stays closed; `--verify` says `convertedAll: false`).
A lineage that converts but does not replay (`replay: mismatch`) is migrated, carries no authority, and is listed.

### Gate without a production dataset (G2 skipped)

`test/migrate-authoring.itest.ts` seeds a legacy database with genUI's OLD reducer and real `v_` hashes (forks, a merge, approvals,
votes, promotions, a public link, a tamper, a reorder, `params`, two collisions), then proves the above.
