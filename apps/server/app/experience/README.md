# `app/experience/` — the dashboard ↔ Experience bridge

genUI's legacy dashboard shape was a `PublicLayoutSchema` (`layout`, served to the
client) plus a `PrivateExecutionManifest` (`manifest`, the MCP execution graph that
hydrates it). loom-ui's shape is a Blueprint `Experience` — a semantic node tree
plus a `providers` map — compiled to `web`/`terminal` by a `SemanticCatalog`. This
directory is the adapter layer between the two: it lets genUI keep writing and
reading its own tables while the rest of the migration moves onto loom-ui's IR
(the `layout`/`manifest` columns were dropped by the one-time 6.3 X1 drop and the migration code was deleted in F5).

> **6.3 D1c:** the stored columns are gone from the runtime (D1b) and the planner's copy of that shape is
> an INTERNAL plan IR (`planner/plan.ts`: `PlanLayout`, `PlanManifest`, `PlanStep`; same shapes, never
> persisted, served or exported). The entry points were renamed: `artifactsToExperience` -> `irToExperience`,
> `diffArtifacts` -> `diffIr`, `experienceToArtifacts` -> `experienceToIr`. Names below that still say
> `layout`/`manifest`/`ManifestNode` mean the IR halves / `PlanStep`.

Nothing here is wired into a live code path yet (no runtime callers land until
Part C onward). This PR ships the adapters, their fixtures and their tests only.

## Files

| File | What it does |
|---|---|
| `catalog.ts` (B1) | genUI's widget registry, expressed as a loom-ui `SemanticCatalog`. |
| `text.ts` (B2) | `MessageLike` (genUI) ↔ `LocalizedText` (loom-ui). |
| `convert.ts` (B3 forward, B4 reverse) | `irToExperience` / `diffIr` (layout+manifest → Experience) and `experienceToIr` (Experience → layout+manifest, the 6.1 dual-write bridge). Never throws — see [Findings](#findings-the-converters-never-throw). |
| `reshapers.ts` | genUI's 8 built-in `(tool, widgetType)` reshapers, wrapped as loom-ui `Named` reshapers. |
| `fixtures.test-support.ts` | Shared fixtures: the offline plan, every `valid` corpus plan (real schema-hash pins), the new `wizard-view` corpus plan, and hand-written legacy rows exercising the edge cases below. |
| `catalog.test.ts`, `text.test.ts`, `convert.test.ts`, `roundTrip.test.ts`, `values.test.ts`, `loomUi.test.ts` | Unit coverage for the above. |

## Widget registry → `SemanticCatalog` (`catalog.ts`)

`catalogFor(ownerId)` builds one `SemanticCatalog` entry per registered widget
type — built-ins plus that owner's own components (`widgetsFor`) — at
`TYPE_VERSION = "1.0.0"`. Each entry resolves to the **same** `KindContract` on
both `web` and `terminal` (genUI has no surface-specific widget behaviour).

The five data shapes map onto loom-ui's framework kinds:

| `canonicalShape` | loom-ui kind | Extra props (beyond chrome) |
|---|---|---|
| `timeseries` | `TimeSeries` | `unit`, `format`, `hiddenSeries` |
| `bars` | `BarChart` | `unit`, `format`, `hiddenSeries` |
| `metric` | `Kpi` | `unit`, `format` |
| `table` | `Table` | `hiddenColumns` |
| `status` | `StatusCard` | (none) |

Non-shape widget kinds:

| genUI concept | loom-ui kind | Notes |
|---|---|---|
| static widget (`entry.static`) | `Note` | prop `text` (`textProps: ["text"]`); binding `"none"`. |
| `entry.type === "form"` | `GenuiForm` (`GENUI_FORM_KIND`) | props `form`, `submit`, `text`; genUI-specific kind name; binding `"none"`. |
| `entry.type === "controls"` | `GenuiControls` (`GENUI_CONTROLS_KIND`) | props `controls`, `submitLabel`, `text`; genUI-specific kind name; binding `"none"`. |
| user component, `render.kind === "declarative"` | `A2UIView` | props `view`, `data`, `text`; binding `"optional"` (a static component inlines `data`; a data-bound one gets it from the binding — "optional absorbs either neighbour"). |
| user component, `render.kind === "sandbox"` | `SandboxView` | props `code`, `data`, `text`; binding `"optional"`, same reasoning. |

**Widened contracts, and why.** Every contract above adds genUI's own **chrome
props** on top of loom-ui's default framework contract: currently just `role`
(`GENUI_CHROME_PROPS = ["role"]`), read by genUI's widget-frame, never by an
`lu-*` element. `withChrome(...own)` is the single place every contract derives
this from, so a new chrome prop is added once and every kind picks it up
(verified by a test that checks every resolved kind, both surfaces). `text` is
declared (as a `textProps` display-text prop) on every kind a handle-less legacy
component can be, since every legacy reader draws such a component's
`config.text` — see the mapping table below. loom-ui
permits this because a kind outside its own builtin catalogue may declare any
contract, as long as every entry resolving to that kind agrees
(`loomCatalogFor` raises `kind-contract-conflict` otherwise) — genUI's `A2UIView`
and `SandboxView` contracts are themselves genUI-defined, not loom-ui builtins.

A widget whose `canonicalShape` has no entry in `CONTRACT_BY_SHAPE` makes
`catalogFor` **throw** at registration time (own-key lookup only —
`Object.hasOwn`, so `"constructor"` or `"toString"` never resolve to
`Object`'s own methods as if they were a shape). This is a startup-time
programming error, not a per-row finding: it means a widget was registered
with an unknown shape, which nothing in `app/experience/` can convert.

## `MessageLike` ↔ `LocalizedText` (`text.ts`)

genUI's `MessageLike` is a bare string or `{ kind: "localized", key, defaultMessage,
params? }`. loom-ui's `LocalizedText` is `{ key: string, fallback: string }` — no
`params`. The mapping:

- `toLocalizedText`: a bare string becomes `{ key: s, fallback: s }` (genUI's own
  "key = text" convention for un-keyed content); a localized value becomes
  `{ key, fallback: defaultMessage }`. Any `params` are silently unrepresentable
  here — `convert.ts` is the layer that turns that into a `localized-params-dropped`
  warning (see below), because only there is there a node/finding to attach it to.
- `toMessageLike` (the inverse): `key === fallback` comes back as the bare string
  (it was one); otherwise `{ kind: "localized", key, defaultMessage: fallback }`.
  `params` never come back — there is nowhere they could have survived to.

## Layout + manifest → Experience (`convert.ts`, forward)

`irToExperience` (fresh Experience from genesis) and `diffIr` (a
diff against an existing base — used by the dual-write path and by
`irToExperience` internally) share one core (`diffCore`) so a stored
legacy row, a freshly generated plan, and a refine diff all land as the **same**
Experience shape.

### Mapping table

| Legacy | Experience | Notes |
|---|---|---|
| a `View` (`layout.views[i]`) | a `ContainerNode` with id `view:<id>` (`viewContainerId`, `VIEW_PREFIX = "view:"`) | Root ids `"root"` and any id starting `view:` are reserved on a `UIComponent` — using one is a `malformed-component` error. |
| view `kind: "wizard"` | the container's Layout `role` set to `"wizard"` (`WIZARD_ROLE`, IR 2.2.0 / ADR 0099, loom-ui gap G2) | genUI's web registers a Back/Next container renderer for this role (`DomRenderOptions.containers`, Part E). Every other surface (terminal, and every other flow kind — form/doc/stack) draws the plain titled `column` — those three flow kinds ARE the plain column, they need no role. |
| `component.position` (`{x,y,w,h}`) | `SemanticNode` placement (`row`, `rowSpan`, `column`, `span`) — **grid views only** | Kept exactly as stored — **no re-normalisation**. A flow view's children get no placement (a flow container places nothing); they carry order instead. |
| a grid view's children | placed in the grid, in reading order `(y, x)` for sibling-order purposes | Order (`orderKeyAfterAll`) only matters where loom-ui reads it (flow containers); a grid reads placement. |
| a flow view's children | unplaced, in **array order** — the same order `renderStack` draws them in | No sort is applied; the stored array order is authoritative for a flow view. |
| `component.opaqueHandle` | `SemanticNode.binding.handle` | Preserved verbatim — comment pins, experiment variants and share links key on it. |
| `component.config` (minus injected keys `a2uiView`/`a2uiCode`) | `SemanticNode.props` | Renamed where the two vocabularies differ: `a2uiData` ↔ `data` (`CONFIG_TO_PROP` / `PROP_TO_CONFIG`). A config key not in the resolved kind's contract is dropped with `undeclared-prop`. `config.text` is a declared (display-text) prop on every kind a **handle-less** legacy component can be — `Note`, `GenuiForm`, `GenuiControls`, `A2UIView`, `SandboxView` — because every legacy reader (web widget-frame, TUI, renderer-terminal, the MCP payload) draws a handle-less component's `config.text` whatever its type. It stays undeclared on the data kinds, whose legacy readers never draw it. |
| `component.title` | `SemanticNode.label` (a `LocalizedText`) | Via `text.ts`, with the `localized-params-dropped` warning when params would be lost. |
| a plan step (`PlanStep`, was `ManifestNode`) that some component's handle names | a `ProviderSpec` in `Experience.providers`, keyed by `outputHandle` | Only for **bound** nodes — see [Providers](#manifest-node--provider-inlined-dependency-closure). |
| `reshape.script` (a QuickJS source string) | `reshaping = { engine: "QuickJS", scriptRef: <content address> }` | `scriptRef` is `contentAddress(script)` (`@loomwork/plugin-content`) — the content IS the address; the caller persists `script → source` from `ConvertResult.scripts`. |
| no script (a built-in reshape) | `reshaping = { engine: "Named", scriptRef: "<tool>|<componentType>" }` | Matches the key `reshapers.ts`'s `namedReshapers` registry uses. A `Named` ref with no matching built-in is a `no-reshaper` error. |
| `node.expectedSchemaHash === ""` | **no provider is built** | A pin is never invented. Reported once per tool as `schema-unpinned` — never `unpinned` guessed at, never a stand-in hash. |
| `{{nodes.<id>.output.<path>}}` template | `{{steps.<id>.output.<path>}}` | `rewriteTemplates` at every string leaf; `unrewriteTemplates` inverts it with the same grammar (a step reference without a path is refused on the way back: `unprojectable-template`). The grammar is legacy's `DEP_TEMPLATE` **exactly** (`compose/manifest.ts`): the path after `.output` is required. A bare `{{nodes.<id>.output}}` (or any other `{{nodes.…` string that is not one) is what legacy passes to the tool **literally** — so does the converter: no dependency, not rewritten, a `bare-node-template` warning. |

### Manifest node → provider (inlined dependency closure)

`providerFor` builds **one provider per bound handle**: the node's own
`MCPToolNode` step, plus every step its transitive dependency closure needs,
**inlined into the same `executionGraph`** — the node's own step is always
**last**. This is Decision-level: loom-ui has no separate "shared step" concept,
so genUI's dependency graph (`dependsOn` + template targets) is flattened per
provider.

- A node no component binds is **never declared as a provider** — an orphan
  provider would fail presubmit pin freshness. It survives only if another
  provider's closure inlines it (no finding); otherwise it is skipped with an
  `unbound-node` warning. Reachability is computed from the bound nodes
  (`dependsOn` + template targets), so a node upstream of a refused provider
  (unpinned or cyclic) is not double-reported as unbound.
- A cyclic closure refuses the whole provider: `dependency-cycle` (one finding
  per distinct cycle, canonicalised to start at its lexicographically-least
  node id, so every provider that meets the same cycle reports it identically).
- A template that names a node the dashboard doesn't have: `unresolved-template`
  (an error, but the one `blockingFindings` exempts — see [the gate](#the-gate-blockingfindings)).
  A `dependsOn` entry naming a missing node that **no template reads** is only a
  `dangling-depends-on` warning: legacy's `selectWaves` skips a missing
  dependency and nothing reads its output, so the node runs exactly as before.
- `filterable` on the built step is `overridableOf(node)`: the node's own
  non-templated argument names, plus its declared `filterable` names, minus
  anything fed by a template and always minus `__user`. **A deliberate
  deviation from legacy:** legacy's `resolveParams` accepts an override for any
  key `in params`, a templated one included; the converter never lets a load
  override a templated argument (it would cut the dependency the template
  expresses). Legacy only escaped this because its capture excludes templated
  nodes from `filterable`; a templated key a caller overrides on the legacy path
  is simply not overridable on the Experience path.

### Diffing against a base: in place, or replaced under the same id

`diffIr` edits a base node in place (`setPlacement`, `moveNode`,
`setLabel`, `setProps`, `bindProvider`) when an op can say the change. It
**replaces** the node — `removeNode` + `insertNode` with the **same id**, at the
target parent, keeping its sibling order in a grid and taking the target's
placement — when no in-place op can: its `type` or `typeVersion` changed (a
widget-variant checkpoint turns a chart into a table under the same id), or
something must be **cleared** (a prop key, the label or the binding vanished —
loom-ui's `setProps` merges, `setLabel` has no clear form, and there is no
unbind). Ids are the join key comment pins, variants and share links use, so
they survive a replacement; nothing is left over and no warning is needed.

A node inserted into, or moved across into, an existing **grid** container
mints its order key after every sibling that container already holds (never
a key a base sibling has); a flow container takes the target's document order.

### Findings (the converters never throw)

**Contract.** Every entry point returns `Finding[]` instead of throwing. A
malformed row is a per-row `error`; anything unforeseen is caught as one
`convert-failed` error, so one bad row never aborts a whole migration batch.
**Callers gate with `blockingFindings`** (below): a result it returns anything
for is not converted, whether or not `experience` is present (an `experience`
can still be returned when the ops replay, so a dry run can inspect it — a
result with any error finding may still carry one, and it must not be run
without gating). `experience` is absent **iff** the ops did not replay, or the
conversion failed outright.

#### The gate: `blockingFindings`

`blockingFindings(findings): Finding[]` (exported from `convert.ts`) is **the
single rule** every caller applies — the dual-write bridge (D5) and the
migration (G) alike: a conversion is usable iff it returns `[]`. It is every
`error` except the spec §3.8.6 exemption `unresolved-template` (a latent
template bug the legacy row already has — legacy resolved it to `undefined`; the
row converts and hydration reports it per load). Warnings never block. Never
re-derive the rule at a call site.

Every finding has a `severity` of `"error"` or `"warn"`. **Errors are what a
caller must gate on** — the row did not convert, or the piece named by the
finding did not. **Warnings are lossy-but-completed normalisations** — the row
converted, but not byte-for-byte as stored (legacy's own past leniency, applied
consistently going forward).

#### Error codes (forward + reverse)

| Code | Direction | Meaning |
|---|---|---|
| `malformed-layout` | forward | `layout.components` or `layout.views` is not an array. |
| `malformed-manifest` | forward | `manifest.nodes` is not an array. |
| `malformed-component` | forward | A component fails its shape check (bad/missing field, or a reserved id `root`/`view:*`). |
| `malformed-node` | forward | A manifest node fails its shape check. |
| `malformed-view` | forward | A view fails its shape check. |
| `unbound-handle` | forward | A component is bound to a handle no manifest node produces. |
| `schema-unpinned` | forward | A step in a provider's closure has `expectedSchemaHash === ""`; no pin is ever invented, so the provider is refused. |
| `dependency-cycle` | forward | A provider's dependency closure is cyclic; the graph cannot run. |
| `unresolved-template` | forward | A node's template reads a node that isn't a data node of this dashboard. **Not blocking** (`blockingFindings` exempts it, spec §3.8.6). |
| `no-reshaper` | forward | A `Named` reshape has no built-in for `<tool>|<componentType>`, and no script. |
| `unknown-type` | forward | A component's `type` is not in the owner's catalogue. |
| `invalid-text` | forward | `config.text` is not a message (string or localized value). |
| `kind-changed` | forward | A node's kind (`container`/`semantic`) changed between base and target (a component id reused for a view container or vice versa). |
| `convert-failed` | forward + reverse | Anything unforeseen; the converter never throws. |
| `shared-handle-type-mismatch` | reverse | Two components of **different types** bind the same handle; legacy's one manifest node can only reshape for the first type. |
| `unknown-handle` | reverse | A bound node's handle has no provider in the Experience. |
| `empty-provider` | reverse | A provider's `executionGraph` is empty. |
| `script-missing` | reverse | A `QuickJS` provider's `scriptRef` has no source in the content store (`scriptSource` returned `undefined`). |
| `unprojectable-reshaper` | reverse | A reshaper legacy cannot run: a non-`<tool>|<componentType>` `Named` ref, or any non-`QuickJS`/`Named` engine (e.g. JSONPath). |
| `unprojectable-template` | reverse | A step argument is a `{{steps.…` reference legacy's `DEP_TEMPLATE` cannot express (e.g. a bare `{{steps.a.output}}`, no path — a planner can write one); legacy would pass it to the tool literally, so the node is not written. Names the node and the argument. |
| `duplicate-step-id` | reverse | Two providers' own steps would collide on the same manifest node id. |
| `dependency-not-projected` | reverse | An inlined step no bound node owns whose arguments legacy cannot express (a `{{steps.…` reference with no path). Every other such step is written as a component-less node — see [inlined steps with no widget of their own](#inlined-steps-with-no-widget-of-their-own-legacys-stillneeded-shape). |

#### Warning codes (forward + reverse)

| Code | Direction | Meaning |
|---|---|---|
| `orphan-view-component` | forward | A component's `viewId` names an undeclared view; kept, unplaced, appended to the first view. |
| `duplicate-output-handle` | forward | Two manifest nodes share an `outputHandle`; the first (as stored) is kept — matches legacy's `nodeByHandle`. |
| `unbound-node` | forward | A manifest node bound by no component, and inlined by no provider, is dropped (not declared). |
| `invalid-priority` | forward | A component's priority is not P0/P1/P2; normalised to **P1** (what legacy's `HydrationController` did with such a value — not P0, not P2 ⇒ batched). |
| `invalid-role` | forward + reverse | A `role` prop/config value is not `"what"`/`"why"`; dropped. |
| `undeclared-prop` | forward | A stored `config` key is not one of the resolved kind's props; dropped. |
| `geometry-clamped` | forward | A stored position was outside the 12-column grid; clamped/rounded, and drawn at the clamped value. |
| `localized-params-dropped` | forward | A localized value's `params` are not carried (`LocalizedText` has none); its text shows unformatted. |
| `dangling-depends-on` | forward | A `dependsOn` entry names a node that isn't a data node of this dashboard, and no template reads it; ignored (legacy's `selectWaves` skips it too). |
| `bare-node-template` | forward | A `{{nodes.…}}` argument that is not legacy's `DEP_TEMPLATE` (e.g. no path after `.output`); passed to the tool literally, as legacy did. |
| `shared-handle` | reverse | Two components of the **same** type bind one handle; the manifest node belongs to the first, so legacy's per-component lookups (authoring view, configure, rebind) miss the second. |
| `nested-container` | reverse | A container nests deeper than a view; its nodes are flattened into the view, unplaced. |
| `root-node-in-first-view` | reverse | A semantic node sits on the root beside declared views; legacy draws it in the first view, so it is written below that view's content. |
| `view-kind-mismatch` | reverse | The stored view kind disagrees with what the container actually draws as; the container wins, written as its own kind. |
| `inlined-step-diverged` | reverse | A provider inlines a dependency step differently from that step's own provider; legacy runs the node once, as its own provider has it. |

A replay failure that isn't one of the above (an op loom-ui itself refuses, e.g.
`handle-mismatch`, `missing-provider`, `provider-still-bound`) surfaces as a
single error finding carrying **loom-ui's own** refusal code and message,
reported at most once per call.

## Experience → layout + manifest (`convert.ts`, reverse — the 6.1 dual-write bridge)

`experienceToIr(exp, fields, scriptSource)` is the inverse of the forward
direction: it keeps the legacy `layout`/`manifest` columns populated while the
Experience is the source of truth. `fields: DashboardFields` carries what an
Experience has no slot for at all — `title`, `timeRange`, `filters`, and the
stored view *kinds* (form/doc/stack/grid/wizard — an Experience only knows
grid-vs-not, plus the `wizard` role). `scriptSource` resolves a `QuickJS`
`scriptRef` back to source from the content store.

Since 6.3 nothing writes the legacy columns. This direction survives as the planner's projection of
an Experience back onto its internal plan IR (revise); no runtime reader or writer of `layout`/`manifest` columns remains.

### Documented, accepted losses (6.1 → 6.3)

These are round-tripped exactly (asserted by `roundTrip.test.ts`), not bugs:

- **A flow-view component's `x`/`y`/`h` becomes synthetic.** A component in a
  non-grid view has no placement in the Experience (a flow container places
  nothing), so it's written back at `{x: 0, y: <running>, h: 2}` (its `w` is its
  span). Neither the web (`renderStack`) nor the TUI read this — both draw a
  flow view in document order, full width. **Two readers do**, and the effect is
  visible: codegen (`codegen/generate.ts`) uses the `y`/`h` for the exported
  HTML/React targets' `grid-row` start/span, so each flow cell now draws 2 rows
  tall at its running row; and the MCP payload (`mcp/payload.ts`'s
  `readingOrder`, sorted by y then x) now lists a flow view's widgets in
  **document order** rather than by their (no-longer-meaningful) stored y.
  Accepted for 6.1 — there is no geometry in the Experience to write back.
- **`filterable` widens.** The written `filterable` is the step's `overridable`
  list: the stored names plus every baked, non-templated param name (never
  `__user`, never a templated param). This is behaviour-neutral: legacy's
  override rule is already `key in params || filterable.includes(key)`, so a
  wider `filterable` changes nothing observable.
- **`dependsOn` is rewritten** as the step's own dependency list: sorted,
  naming every node a template reads (not just what was originally declared).
- **An unbound component's `priority`** is not carried (nothing schedules a
  component with no handle); written as `P2`.
- **A label / view title / text prop whose key equals its text** comes back as
  the bare string (see `text.ts`); a localized value's `params` never survive
  either direction.
- **A binding's `sensitivity`** has no legacy slot at all.
- Whatever the forward direction already normalised with a warning (an orphan
  view component appended unplaced, a bad priority loaded as P1, clamped
  geometry, an invalid role dropped, an undeclared prop dropped, the first node
  of a duplicate handle, an unbound un-inlined node dropped) comes back **as
  that normalised value**, never as the originally-stored one — there is no
  "original" left in the Experience to recover.

### Inlined steps with no widget of their own (legacy's `stillNeeded` shape)

A manifest node that no component binds, but that survives because another
provider's closure **inlines** it, converts cleanly in the forward direction
(no finding at all — see [Providers](#manifest-node--provider-inlined-dependency-closure)).
It is what legacy's own edit leaves behind: `applyOpsToArtifacts` removes a
widget but keeps its node while a dependent still reads it (`stillNeeded`), and
removing that widget on the Experience path (`removeNode`, then the orphaned
provider retired) leaves the same thing — a step only a dependent inlines.

Going back, legacy's `selectWaves` resolves dependencies **by manifest node
id**, so the step is written as a **component-less node**: the id, tool,
arguments, schema pin, dependencies and filterable names legacy runs it by. What
the Experience no longer has is written neutrally — a reserved `componentId` and
handle of its own (`dep:<stepId>`; `:` is outside the component-id alphabet, so
readers that index nodes by `componentId` never see it shadow a live widget),
`componentType: ""`, `reshape: {}`, priority `P2` — because legacy reads those only for a node some component
requests, which this node never is. The forward converter reads the row back as
the same inlined step (asserted by `roundTrip.test.ts`).

The one case still refused, with `dependency-not-projected` (an **error**), is
such a step whose arguments legacy cannot express — a `{{steps.…` reference with
no output path — since writing the node would pass that string to the tool
literally.

## How to add a widget type

1. Register it where genUI's other widgets are: `apps/server/app/compose/catalogue.ts`,
   via `registerWidget` (built-in, at module load) or `registerUserWidget(ownerId, entry)`
   (per-owner, runtime). Give it a `type`, and either a `canonicalShape` (a data
   widget) or `static: true` (an inline-content widget), plus `defaultSize`,
   `goodFor`, etc., as the other entries do.
2. `catalogFor` (`catalog.ts`) picks it up automatically through `widgetsFor(ownerId)`
   — no change needed there for an existing canonical shape, `form`/`controls`
   type, static widget, or user-component render kind (`declarative`/`sandbox`).
3. **If the widget introduces a genuinely NEW canonical shape** (one of the five
   in the mapping table above doesn't fit), add a `kind` for it in
   `CONTRACT_BY_SHAPE` in `catalog.ts` — the shape string is the exact
   `CanonicalDataShape.type` discriminant, and the contract's `props` should use
   `withChrome(...)` so it automatically carries genUI's chrome props. Without
   an entry there, `catalogFor` throws at registration (see
   [Widget registry](#widget-registry--semanticcatalog-catalogts) above) rather
   than silently admitting a widget nothing can render.
4. If the widget needs a built-in (script-free) reshape, add it to
   `apps/server/app/experience/reshapers.ts`'s `BUILTINS`, keyed
   `"<tool>|<widgetType>"` — `reshapers.ts` in this directory wraps the whole
   registry as loom-ui `Named` reshapers automatically (`NAMED_RESHAPER_KEYS`).
   No script means the model omits `reshape.script` (token saving) and hydration
   skips the QuickJS sandbox for that widget.

## Fixtures

`fixtures.test-support.ts` is the shared fixture set for `convert.test.ts`,
`roundTrip.test.ts` and `values.test.ts`:

- the offline plan and every `valid` corpus plan (`apps/server/test/corpus/plans/`),
  pinned with the domain server's real `expectedSchemaHash` values (so
  `schema-unpinned` never fires on a fixture that's supposed to be clean);
- a new `wizard-view` corpus plan, exercising the `WIZARD_ROLE` mapping end to end;
- hand-written legacy rows for the edge cases: views including a wizard, a user
  component with inline data, a dangling dependency, and an unpinned tool.

`values.test.ts` (B5) covers every `(tool, widgetType)` Named reshaper against
an **empty**-input fixture, plus two **null-cell** fixtures — proving loom-ui's
value contracts accept "no data yet" without a caller having to special-case it
(an empty array reshapes to `[]`, which satisfies every array-valued contract
field; `null` numeric/string cells reshape to `0`/`"null"`, both valid).

## loom-ui version

genUI now installs `@loomwork/ui-*` from npm (the `next` dist-tag; exact versions in `pnpm-lock.yaml`).
Before that it linked `link:../loom-ui/packages/*` through `pnpm.overrides`,
pinned at `ea2c3a9` (Blueprint IR 2.2.0, ADR 0099 — container Layout `role`, the
mechanism `WIZARD_ROLE` depends on). `apps/server/vitest.config.ts` excludes
`.loom/**` from unit runs (B0) so `loom-compile` output never leaks into the
unit suite as a phantom test file.
