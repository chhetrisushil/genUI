# `app/planner/` — `GenuiPlanner`: genUI behind loom-ui's `Planner` SPI

`GenuiPlanner` (`genuiPlanner.ts`) implements loom-ui's `Planner` (`compose`/`revise`,
`@loomwork/ui-planner`). It is genUI's existing generate/refine/repair prompts and
plan validation, unchanged in behaviour, wrapped so that:

- the whole plan — every model call, every tool sample, every sandbox proof —
  runs inside **one** `ctx.decide`, so a replay serves the decided value and
  calls nothing;
- the decided value is a `DashboardPlan` / `DashboardRevision` that carries
  genUI's own shapes (`layout`/`manifest`-derived `fields`, `data`, `scripts`,
  the outcome trace) **beside** loom-ui's `PlanResult` (`ops`, `findings`,
  `report`) — **when the caller reaches it through `composeDashboard`/
  `reviseDashboard` directly.** The SPI-level `compose`/`revise` methods (what
  a generic `Planner` consumer calls) return only the narrow `PlanResult`.
  `reviseForDrift` is generic over its reviser's result (loom-ui **G10**), so
  the repair flow hands it `driftReviser(flowId)` — `reviseDashboard` — and gets
  the whole `DashboardRevision` back (`scripts`, `fields`, `data`);
- `checkPlannerConformance` (loom-ui's conformance kit) passes against it.

**It is the live path (6.1, Part H).** `generate-dashboard`, `refine-dashboard` and
`repair-experience` are thin flows around it (`../flows/`):

```
generate  → planner("generate-dashboard").composeDashboard(...)   one decision
refine    → planner("refine-dashboard").reviseDashboard(...)       one decision
repair    → reviseForDrift(driftReviser("repair-experience"), …)   one decision
```

Each flow folds the decided ops onto its base (`composed.ts`), seals, emits
`EXPERIENCE_COMPOSED` (ref = the content address `putVersion` writes) and returns the sealed
Experience; the service stores it with `writeCheckpoint` and records usage per dashboard from
`PlanReport.usage`. `EXPERIENCE_COMPOSED` means *composed*, not *necessarily stored*: it is emitted
inside the execution, before the service writes, so a 422 (legacy projection refused), a 409 head
race or a failed repair write leaves an event whose `ref` names a blob that was never put. Resolve
`ref` through the version store before relying on it; do not move the emit after the write. The repair uses `driftReviser` rather than the SPI's `revise` so the revision's
`scripts`/`fields` survive (loom-ui G10). The legacy generate/refine loops were deleted in 6.3 D1b.

## Files

| File | What it does |
|---|---|
| `instance.ts` (H1) | `planner(flowId)` — the process's planner (the boot guard is set by `config.ts` via `bindPlannerRuntime`, so a flow never imports the config), `driftReviser(flowId)`, and `setPlannerForTests`. Every call it makes goes through the decider's scope (see below). |
| `composed.ts` (H1) | `foldAndRecord` — replay the decided ops onto the base, seal (canonical key order, loom-ui G19), emit `EXPERIENCE_COMPOSED` (ref = the address `putVersion` stores it at). |
| `context.ts` (C3) | `ComposeContext`/`ReviseContext` (zod, with defaults) — what a caller records beside the intent/request; `capabilitiesFromTools`/`toolsFromCapabilities` — genUI's `ToolInfo` ↔ loom-ui's `CapabilityRef`. |
| `model.ts` (C2) | `GenuiModel` + `transientModel(invoker)` — genUI's `LLM_GENERATE`/`LLM_REFINE`/`LLM_REPAIR` effects, invoked with `invokeTransient` from inside a decision. |
| `genuiPlanner.ts` (C3/C4) | `GenuiPlanner`: `compose`/`composeDashboard`, `revise`/`reviseDashboard`, `planFromExperience`. |
| `testing.test-support.ts` (C3) | `recordingContext` (a decide-and-replay fake), `countingProvider` (usage-reporting counter), `offlinePlanner()` — shared by every test file below. |
| `genuiPlanner.test.ts`, `model.test.ts`, `revise.test.ts`, `conformance.test.ts`, `drift.test.ts` | Unit coverage; see [Testing](#testing-offline-no-network) below. |
| `../compose/executor.ts` (C1) | `PlanExecutor`: `durableExecutor(ctx)` (today's flows) or `transientExecutor(invoker)` (inside a decision) — the one seam `validatePlan` samples tools and proves scripts through. |

## Authority: a planner's calls run as the deciding flow

`compose`/`revise` make their model calls, tool samples and sandbox proofs through the
`ctx.decide` **scope** (`scope.invokeTransient`, loom L30), adapted by loom-ui's
`scopeInvoker(scope)`. The scope runs each call AS the deciding execution: its real `workflowId` /
`executionId`, its full principal (actor and delegation token), composed cancellation and budget
admission. So `capabilities/authz.ts` needs no special case: the flow's own row is the ceiling and
a narrower delegation binds a planner call exactly as it binds the same child calling directly.
`instance.ts` builds the invoker (and the model over it) **per decider**, so nothing built on a
scope is shared across executions; `planner(flowId)` takes no identity from its argument (the
flow id is the static anchor `grants.test.ts` reads). A caller-supplied `principal` / `as` /
`resources` is refused by `scopeInvoker`. A read-path call that names nothing (hydration) is still
`workflowId: "transient"` and keeps its two effects.
`grants.test.ts` derives each flow's effects from its `planner("<flow>").…` call sites
(`composeDashboard` → `llm.generate`, `reviseDashboard` → `llm.refine`, `reviseForDrift` →
`llm.repair`), so the row and the code cannot drift.

## The decision boundary

`compose` and `revise` each make **exactly one** `ctx.decide(decisionId, () => ...)`
call. Everything that follows runs **inside** that decider, transiently
(`@loomwork/effect-runtime`'s `invokeTransient`, ADR 0066 — the registered effect's
middleware and the provider's own quota/retry handling run; nothing is
journaled per call):

- the model calls (`GenuiModel.generate`/`refine`/`repair`, `model.ts`) —
  genUI's real registered `llm.*` effects, including any parse retry;
- the tool samples and sandbox proofs `validatePlan` runs to check the
  model's plan against live tools (`transientExecutor`, `../compose/executor.ts`);
- for drift repair, the sandbox `put`/proof of the newly authored QuickJS
  script.

The **decided value** is the whole `DashboardPlan` (compose) or
`DashboardRevision` (revise) — `ops`/`findings`/`report` (loom-ui's contract)
plus genUI's own `fields`/`data`/`scripts`/`outcome` (compose only). A replay
of the same decision serves every one of those fields with **no** model call
and **no** tool call: `conformance.test.ts` proves this by asserting
`provider.calls` is unchanged across a second `compose`/`checkPlannerConformance`
run on the same `ctx`.

**A model call that throws (the llm middleware gives up — e.g. every retry
exhausted) rejects the decider.** Nothing is recorded for that attempt: the
whole `ctx.decide` call rejects, exactly as it would with no planner in the
loop at all, and a later run of the same decision re-plans from scratch. This
was a deliberate ruling (not a gap): journaling a transient provider outage as
a "failed plan" the caller can only re-request under a **new** decision id
would be strictly worse than letting the caller retry the same one.
`genuiPlanner.test.ts` has a dedicated test for this (`ctx.decisions` stays
empty after a throwing model call).

## The context contract

`ComposeInput.context`/`ReviseInput.context` are `unknown` in loom-ui's SPI —
"resolved and recorded by the caller" (ADR 0092), rendered into the prompt
verbatim as data, never fetched. `context.ts` gives genUI's shape to that slot:

```ts
ComposeContext = { dashboardId, ownerId, nowIso, document?, brandGuide? }
ReviseContext  = ComposeContext & { fields: DashboardFields, scripts: Record<scriptRef, source> }
```

Every field but `document`/`brandGuide` has a **default** (`ComposeContext.safeParse(input.context ?? {})`),
because loom-ui's own conformance kit calls `compose`/`revise` with **no**
context at all — the kit has no opinion on genUI's fields, so the defaults
must be enough to compose something (`conformance.test.ts` runs exactly this
path, un-parametrised, and asserts `[]` findings). A production caller (Part H)
always passes all three real values.

**Why `ownerId` and `nowIso` are part of the decision:** `planDecisionId` keys
on `context` verbatim, so a different owner or a different clock reading is a
**different decision**, never a cache hit against another owner's or another
moment's plan. This matters beyond cache correctness: the model is prompted
from `catalogueDocFor(c.ownerId)` (that owner's catalogue, built-ins plus their
own registered components), but the ops are validated and converted against
`input.catalog` — a **separate** argument the caller supplies. `GenuiPlannerOptions`'s
TSDoc states the precondition explicitly: **`input.catalog` MUST be
`catalogFor(ownerId)` for the same owner the context carries.** If a caller
ever let those two diverge, a kind the model was validly offered (from the
wrong owner's catalogue) could be refused by validation against the real one —
and that refusal is not a model mistake, so it is **not retried**; the plan
just fails. `genuiPlanner.test.ts` has a two-owner test (`alice`/`bob`) proving
per-owner catalogue isolation actually holds for `compose`; `revise.test.ts`
has the same proof for **both** revise paths — a refine test (alice's user
widget reaches only alice's refine prompt/ops) and a repair test (a widget
type only alice's catalogue resolves is refused for bob with
`repair-unsupported`, before any model call, and still repairs normally for
alice) — since refine and repair each read `c.ownerId` independently of
compose's own check.

The clock (`nowIso`) is in the same key for the ordinary reason a clock reading
belongs in a decision's inputs at all: it reaches the prompt (`base.nowIso`)
and the validation/materialisation calls (`c.nowIso`), so two calls made at
different times are, correctly, two different decisions — a replay must never
serve yesterday's "today" into tomorrow's dashboard.

## Attempts, the report, and the outcome trace

There are **two** separate "one entry per attempt" records in play, and they
answer different questions:

- **loom-ui's `AttemptTrace`** (`@loomwork/ui-planner`: `{ parsed, findings, usage? }`),
  accumulated into `PlanReport.attempts`. **One entry per MODEL CALL** — a
  parse retry (the raw JSON failed the zod gate, asked again) is its own
  attempt, distinct from a validation retry (a well-formed plan whose data
  wiring failed against live tools). `PlanReport.firstAttemptValid` is
  loom-ui's own definition of "clean": exactly one attempt, and it parsed —
  `firstValid` in `genuiPlanner.ts` computes it that way so it means what the
  conformance kit expects it to mean. A refusal made **before** any model call
  (an invalid context, an unsealed base, a missing script) still produces
  **one synthetic failed attempt** carrying the refusal's findings — the
  report is never attempt-less, because loom-ui's kit requires at least one.

- **genUI's own `AttemptTrace`** (`../compose/outcome.ts`; imported into
  `genuiPlanner.ts` as `GenuiAttempt` to avoid the name clash) —
  `{ parseRetried, planParsed, widgetsPlanned, widgetsValidated, diagnostics }` —
  feeds `summarizeGeneration` to produce `DashboardPlan.outcome: GenerationOutcome`
  (`clean`/`retried`/`partial`/`failed`, plus `widgetsKept`/`failureKinds`).
  This is genUI's pre-existing partial-success accounting (see the comment
  block at the top of `outcome.ts`): unchanged by this migration, computed
  from the same generate loop, just now living inside the decider instead of
  the flow. `partial()` (bottom of `genuiPlanner.ts`) is genUI's policy for
  **which** widgets ship when the last attempt only partially validates: keep
  every validated data widget and every static one, prune the filter
  catalogue to match. `revise`'s repair path has an equivalent policy at the
  per-handle level — see [Drift repair](#drift-repair-sample-provenance) below —
  but does not use `GenerationOutcome`; `DashboardRevision` has no `outcome`
  field, only `report`.

Usage accounting is shared by both paths (`usageMeter()`): it reads a model
reply's usage once, through loom-ui's `readReportedUsage` (validates the shape,
normalises `-0`, "absent" stays absent — never coerced to zero) and sums it
with `addUsage` (refuses rather than saturates past `Number.MAX_SAFE_INTEGER`).
A refusal of either kind becomes a `usage-invalid` **warning** on that attempt
and is **not** recorded into the running total — the same wording loom-ui's
own `ReferencePlanner` uses for a hostile provider. `PlanReport.usage` is part
of the **decided** value, so it replays as the exact same numbers with no
model call — `conformance.test.ts` asserts `report.usage?.inputTokens > 0`
after a served (replayed) `compose` call, not just after the first one.

## `compose`

`composeDashboard` runs genUI's existing generate loop (`maxAttempts`, default
2) inside the decision: build the prompt from `ComposeContext` and the offered
tools, call the model, on a parse failure retry once, run `validatePlan`
(`transientExecutor`) against the plan's tool calls, and on success convert the
validated layout+manifest into loom-ui ops via `irToExperience`
(`../experience/convert.ts`) — from **genesis**, so the ops apply cleanly to
any base sharing that root. The converted `Experience` is then re-validated
with `validateExperience(experience, input.catalog, surface)`. The gate for
"did this attempt succeed" is **`blockingFindings(findings)`**
(`../experience/convert.ts`), **never** a bare severity filter: a shipped
plan's findings can legitimately include error-severity findings the
conversion rule treats as non-blocking (e.g. `unresolved-template`, which
hydration re-reports per load). `DashboardPlan`'s TSDoc and the code's own
comments repeat this rule at every gate site — it is the single most
important non-obvious contract in this directory, because getting it wrong
either serves an inconvertible plan or silently refuses a convertible one.

## `revise`

`reviseDashboard` distinguishes a plain refine from a drift repair by shape:
`reviseForDrift` (loom-ui) nests the caller's own context under `caller` and
adds a `drift` array; a plain refine's `context` is the caller's context,
un-nested. Both run **one** `ctx.decide` (policy `genui.refine@1.0.0`) and
return **exactly one** `prompt` `Operation` wrapping every change as
`materialized` primitives.

**Refine.** Projects the current base (`input.experience`) back into genUI's
own `ComposePlan` shape (`planFromExperience`/`projectPlan`) — this needs every
QuickJS source the base's providers use, read first from the caller's
`ReviseContext.scripts`, then from the content store (`sourcesOf`, one batched
read for whatever's missing). If the base can't be shown to the model at all
(e.g. a script neither map has), the revision is refused (`script-missing`)
**before any model call** — showing the model a plan with a hole in it would
silently drop what it couldn't show. Otherwise: genUI's refine loop (parse
retry as its own attempt), `validatePlan` (tools not touched by the refine are
marked `preexisting`, so pre-existing backend drift on an untouched widget
isn't blamed on this revision), `diffIr` against the base, then the
same replay + `validateExperience` + `blockingFindings` gate `compose` uses.
An empty diff still returns a `prompt` op (with nothing materialised) plus a
`no-change` warning, rather than treating "the model agreed nothing should
change" as a failure.

## Drift repair: sample provenance

Hydration detects **output drift** per provider **handle** when a reshaped
value stops satisfying the widget's contract (`executeProvider`, `@loomwork/ui-hydration`,
with `captureSample: true`), and hands the planner a `DriftRecord[]` through
`reviseForDrift`. `repair()` (`genuiPlanner.ts`) re-authors one QuickJS script
per drifted handle from **that handle's own** raw sample — never a sibling's,
even one on the exact same tool:

- **The sample** comes **only** from `ReviseInput.observed` (loom-ui G8:
  `Readonly<Record<handle, TaintedValue<unknown>>>`, built by
  `observedSamples(drift)` and passed by `reviseForDrift` as a channel
  separate from `context`). A handle with no entry there is reported as
  `repair-unsampled`, never guessed from a capability's tool-level
  `sampleOutput` — two handles that call the same tool with different
  arguments return different outputs, so a tool-level sample can't say whose
  output it is. (loom-ui's `driftCapabilities` still builds that tool-level
  fallback, for a `Planner` that doesn't read `observed` — this one does, so
  it never uses it.)

  **The sample *values* are never part of the decision id** — `planDecisionId`
  never hashes them, the same way a `CapabilityRef.sampleOutput` isn't (a
  re-fetched sample of an unchanged shape must not silently re-plan). But
  **which handles have one at all is**: `reviseDashboard` passes
  `observedHandles: Object.keys(input.observed)` into `planDecisionId`, which
  sorts and hashes that list. Omitting it (an earlier bug in this file) let
  two revise calls that are otherwise byte-identical — same base, request,
  catalogue, capabilities and `context` — collide on one decision id when they
  disagreed only on which handles carried a sample: a report with no sample
  for handle X, decided first as `repair-unsampled`, would then be replayed
  verbatim for a later report that *does* have X's sample, silently serving
  the earlier (unrepaired) result instead of repairing it. Covered by
  `revise.test.ts`'s "the decision id keys on WHICH handles have an observed
  sample" test, which fails exactly this way without `observedHandles`.
- **The drifted step** the model is told about (so it can name the tool
  correctly in the prompt) comes from `DriftContextEntry.stepId`, which
  hydration sets to the **terminal** step of the provider's execution graph —
  never the first step (`driftedStep` in `genuiPlanner.ts`; a dependent
  widget's first step is its *dependency's* tool, not its own — pre-flight P14
  / loom-ui gap G4). Only when **no** record for a handle names a `stepId`
  does the code fall back to recomputing it (`terminalSteps` — the provider's
  single terminal step). Two records for one handle that name **different**
  `stepId`s resolve to nothing (`named.size > 1`) — an impossible drift report,
  reported as `repair-unsampled` rather than picking one arbitrarily; likewise
  a `stepId` absent from the graph, or a provider with several terminals and
  no record naming one. `revise.test.ts` covers all three: an unknown
  `stepId`, a fallback with none given, and disagreeing `stepId`s on one
  handle.

Once the model returns a script, it's `put` into the sandbox's content store
**before** it's proved (the sandbox only resolves a `scriptRef` through its own
store) and proved twice: genUI's own canonical-shape gate
(`CanonicalDataShapeSchema` plus the widget's exact shape name), then the
**same check hydration runs at load time** — `checkKindValue` over every kind
`handleKinds(experience, catalog, surface)` says the handle feeds, in sorted
order — so a script that would fail hydration's own gate is never shipped as
"repaired". A script that fails either proof is left in the content store
(content-addressed, referenced by nothing — garbage, never served) and the
attempt retries.

**Partial repair ships.** A handle that can't be repaired
(`repair-unsampled`/`repair-unsupported`/`repair-failed`) is an **error**
finding only when **nothing at all** was repaired (`ops` empty — the whole
revision fails); beside at least one successful repair it's a **warning**, so
the handles that *could* be fixed still ship in one `prompt` op, and the
summary says so explicitly (`"Repaired k of n drifted data mapping(s). Not
repaired: …"`). The unrepaired handle simply drifts again on its next
hydration.

**A failed attempt's retry text is fenced too (ADR 0085), not just the initial
sample.** A repair loop feeds the PREVIOUS attempt's failure back to the model
(`RepairInput.previousError`) so it can try again — and that failure text can
itself quote the sample: a `checkKindValue`/canonical-gate refusal describes
what the *reshaped value* looked like, and a sandbox exception's message is
whatever the crashing script's own code chose to say, which can embed the raw
sample it crashed on. None of that is safe to interpolate into a plain
instruction string. So `previousError.error` (what `retryNote` — `../llm/effects.ts`
— folds directly into the instruction) is held to **fixed vocabulary only**:
a model's own parse error, a bounded kind name (`value-contract: the reshaped
value does not satisfy kind "Kpi"'s contract`), or a zod issue reduced to
`{code, path}` with `message`/`received` stripped. Anything that can't be
reduced that way — today, only a sandbox crash's exception message — travels
as `previousError.detail`, a **tainted** value sent as its own message
(`buildRequest` for `LLM_REPAIR`/`LLM_RESHAPE`), exactly like the sample
itself; `retryNote` only adds a pointer to it ("See the flagged excerpt
above…"), never the text. The FINDING a caller sees for that attempt keeps the
full, human-readable message either way (`genui:invalidCanonicalShape`,
`value-contract`, `genui:reshapeCrashed`) — that sink is never replayed into a
prompt, so richness there is free. Covered by `untrusted-content.test.ts`
(the `previousError.detail` channel is fenced, never folded into the plain
instruction) and `revise.test.ts`'s sandbox-crash test (an end-to-end proof
that a crash naming a marker from the live sample reaches the retry ONLY
inside a fenced message).

## Conformance

`conformance.test.ts` runs loom-ui's `checkPlannerConformance` against
`GenuiPlanner` and asserts `[]` findings — no disagreement between the kit's
expectations and genUI's shipped behaviour, so nothing here has ever had to
special-case the kit. Two vacuity guards go beyond the bare pass:

- the kit's `usage-not-replayed` check would trivially pass if usage were
  absent on both the recorded and the replayed call, so the test also asserts
  `provider.calls > 0` and that the served (replayed) `report.usage` token
  counts are both `> 0` — the check is proven live, not vacuously satisfied;
- a negative test passes a `ctx` whose `decide` never records anything and
  asserts the kit reports `replay-recalled-model` — proof the kit is actually
  wired into this suite, not merely imported.

## Testing (offline, no network)

Every test in this directory runs against `offlinePlanner()`
(`testing.test-support.ts`): an `EffectRuntime` wired with genUI's offline
compose effects (`../../test/fixtures`'s `offlineComposeEffects`) over an
`OfflineLlmProvider` (deterministic, rule-based "model"), wrapped in
`countingProvider` so a test can assert `provider.calls` — the only way to
prove a replay skipped the model rather than merely returning the same
answer twice by chance. `recordingContext()` is a minimal `DecideContext`: the
first `decide` call for an id runs the decider and stores a **deep-cloned**
copy of the result (so two calls returning the "same" object by reference
can't fake a passing replay test either); the second serves it. Together they
let this whole directory's suite — generation, refine, repair, conformance —
run with no LLM, no MCP server and no sandbox process outside the in-repo
QuickJS evaluator, which is also why `pnpm --filter @genui/server test` can
run `GENUI_VERIFY_STRICT=1` in CI with no network egress at all.

## The quota-accounting test is honest, not an enforcement proof

`model.test.ts` has a test that runs a real provider failure through genUI's
**actual, registered** `middleware` array (not a stub) and asserts the retry
middleware re-drives the call and the final usage comes from the successful
attempt. **genUI wires no quota or metering middleware today** (see the
"HONEST LIMIT" comment in `../llm/effects.ts`). So that test — and the
transient-invocation design generally — proves two things and **not** a
third:

1. a planner's model calls really traverse genUI's real effect middleware
   chain (retry included), not a bypassed shortcut invented for the planner;
2. usage maps through cleanly (§ [Attempts, the report, and the outcome
   trace](#attempts-the-report-and-the-outcome-trace) above) with the same
   shape a loom provider already reports.

It does **not** prove any quota is *enforced* on planner calls, because none
exists to enforce — this is exactly as true of genUI's legacy durable flows,
which call the same effects. `LlmQuotaError` handling that does exist lives in
a provider or `FallbackProvider`, below the middleware layer, so it applies to
a transient call exactly as it would to a durable one; there is simply no
metering middleware in the stack for either path to be gated by.

## loom-ui version

genUI now installs `@loomwork/ui-*` from npm (the `next` dist-tag; exact versions in `pnpm-lock.yaml`).
Before that it linked `link:../loom-ui/packages/*` through `pnpm.overrides`,
pinned in CI by `LOOM_UI_REF` (`.github/workflows/ci.yml`; `10c3de7` at Part H, which contains
G4 — a drifted provider's sample is keyed on the step that drifted — and G10/G11). It was
`c8579c1` when this planner was written (usage helpers `readReportedUsage`/`addUsage`, per-handle
drift samples on `ReviseInput.observed`/`DriftContextEntry.stepId`, the
`compile` title option) — see `a702720` and `dd7fe58`/`819a14d` in this
branch's history for the switchover from the prior pin's interim
`ReviseContext.observedSamples` field, which has been removed.
