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
