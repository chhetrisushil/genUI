import { createHmac } from "node:crypto";
import { messageOf } from "@genui/i18n";
import {
  type CanonicalDataShape,
  type ExperienceWire,
  type PublicLayoutSchema,
  type TranslatableText,
  pruneFilterCatalogue,
  withoutDependentFilters,
} from "@genui/shared";
import {
  type CompileResult,
  type Experience,
  type Finding,
  type Intent,
  type LocalizedText,
  type Operation,
  type SemanticCatalog,
  type Surface,
  apply,
  compile,
  findNode,
  isContainer,
  rebuild,
  replay,
  walk,
} from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import {
  HYDRATION_PROJECTION_ID,
  HYDRATION_PROJECTION_VERSION,
  type HandleInventory,
  type RevisionFn,
  handleInventory,
} from "@loom-ui/hydration";
import { EXPERIENCE_OP_ACTION, interpretAction, orphanedProviders } from "@loom-ui/planner";
import type { ContentRef } from "@loom/plugin-content";
import { authoringCatalogFor } from "../authoring/catalog";
import { withPreviewBindings } from "../authoring/preview";
import { widgetEntryFor } from "../compose/catalogue";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { UserFacingError } from "../errors";
import { memoizeLru } from "../experience/boundedMemo";
import { catalogFor } from "../experience/catalog";
import {
  type DashboardFields,
  artifactsToExperience,
  blockingFindings,
  diffArtifacts,
  experienceToArtifacts,
  fieldsOf,
} from "../experience/convert";
import { toLocalizedText } from "../experience/text";
import { hydrationRevisionKey, placeholderAliasKey } from "../http/auth";
import * as store from "../store/dashboards";
import type { CheckpointRecord } from "../store/dashboards";
import { appDb } from "../store/db";
import { getVersion } from "../store/experiences";
import {
  CONVERTER_VERSION,
  type Conversion,
  LEGACY_ROW_COLUMNS,
  type LegacyRow,
  convertLegacyRow,
  intentForDashboard,
  persistConversion,
} from "../store/legacyConversion";
import { scripts } from "../wiring";
import type { LayoutOp } from "./layoutOp";
import { resolveTranslations, translationOf } from "./translate";

// ── Serving an Experience (spec §3.3, §3.6) ──────────────────────────────────
// What leaves the server for a dashboard: its Blueprint compiled for the viewer's locale, the
// public handle inventory (handle → keyed revision) and the dashboard's own fields. Providers —
// execution graphs, tool names, script refs, schema hashes — NEVER leave the server; the client
// asks for a handle by name and the server runs the provider (`serveHandles`).

export interface CheckpointExperience {
  experience: Experience;
  fields: DashboardFields;
  versionHash: string;
}

/** The checkpoint's Experience, or undefined for a legacy row (`version_hash IS NULL`). */
export async function experienceOf(
  ckpt: CheckpointRecord
): Promise<CheckpointExperience | undefined> {
  if (ckpt.versionHash === undefined) return undefined;
  const experience = await getVersion(ckpt.versionHash);
  return {
    experience,
    fields: ckpt.fields ?? { title: ckpt.layout.title },
    versionHash: ckpt.versionHash,
  };
}

/** Every localized string the compile resolves: container titles, node labels, text props. */
export function collectLocalized(exp: Experience): LocalizedText[] {
  const out: LocalizedText[] = [];
  walk(exp.root, (n) => {
    if (isContainer(n)) {
      if (n.title) out.push(n.title);
      return;
    }
    if (n.label) out.push(n.label);
    const text = n.props.text;
    if (typeof text === "object" && text !== null && "key" in text && "fallback" in text) {
      out.push(text as LocalizedText);
    }
  });
  return out;
}

/** `LocalizedText`s as the translatable items the catalogue and the spec are built from. */
export function translatableOf(texts: readonly LocalizedText[]): TranslatableText[] {
  return texts.map((l) => ({
    text: l.fallback,
    origin: "authored",
    ...(l.key !== l.fallback && { key: l.key }),
  }));
}

/**
 * Every translatable string a checkpoint's compile resolves — its Experience's labels, container
 * titles and text props, plus the dashboard's own title — read from the Experience (a row not yet
 * converted is converted in memory), never from the stored layout. Empty for a row the converter
 * refuses. The content-extraction scripts (`i18n:extract-content`, `i18n:spec`) read this.
 */
export async function checkpointText(ckpt: CheckpointRecord): Promise<TranslatableText[]> {
  const ce = (await experienceOf(ckpt)) ?? (await experienceForCopy(ckpt));
  return ce === undefined
    ? []
    : translatableOf([...collectLocalized(ce.experience), toLocalizedText(ce.fields.title)]);
}

/**
 * One `resolveTranslations` batch per compile: the same key → text lookup the server's
 * `resolveTranslations` uses. A label whose key IS its text was a bare string, so it is looked up by text alone.
 * `extra` joins the batch — the dashboard title, which is a field beside the tree.
 */
export function labelResolver(
  exp: Experience,
  locale: string,
  extra: readonly LocalizedText[] = []
): (l: LocalizedText) => string {
  const map = resolveTranslations(translatableOf([...collectLocalized(exp), ...extra]), locale);
  return (l) => translationOf(map, l.key) ?? translationOf(map, l.fallback) ?? l.fallback;
}

/**
 * A user component's render definition rides in props at serve time, never in the stored
 * artifact: the owner's catalogue entry is read per serve, so an edited component renders its
 * current definition and the sealed Experience (and its versionHash) is untouched. Returns `exp`
 * itself when the owner's catalogue renders nothing in it.
 */
export function withUserRender(exp: Experience, ownerId: string): Experience {
  let touched = false;
  const root = rebuild(exp.root, (n) => {
    if (n.kind !== "semantic") return n;
    const render = widgetEntryFor(ownerId, n.type)?.render;
    if (render === undefined) return n;
    touched = true;
    const props = {
      ...n.props,
      ...(render.kind === "declarative" ? { view: render.view } : { code: render.code }),
    };
    return { ...n, props };
  });
  return touched ? { ...exp, root } : exp;
}

function compileWith(
  exp: Experience,
  ownerId: string,
  surface: Surface,
  resolveLabel: (l: LocalizedText) => string,
  /** The dashboard's own title — required: absent, compile would title the Blueprint with the intent (the generate prompt). */
  title: LocalizedText,
  /** The catalogue the nodes resolve against (default: the owner's dashboard catalogue). */
  catalog: SemanticCatalog = catalogFor(ownerId)
): CompileResult {
  return compile(withUserRender(exp, ownerId), {
    surface,
    catalog,
    hydrationProjectionId: HYDRATION_PROJECTION_ID,
    hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
    resolveLabel,
    title,
    placeholderKey: placeholderAliasKey(),
    // Production never falls back to a random per-process alias key (it would differ per replica).
    requirePlaceholderKey: process.env.NODE_ENV === "production",
  });
}

/** Keyed (HMAC over the server secret): a client cannot confirm a guessed provider offline. */
export const revisionOf: RevisionFn = (handle, fingerprint) =>
  createHmac("sha256", hydrationRevisionKey())
    .update(`${handle}\u0000${fingerprint}`)
    .digest("hex");

export function inventoryOf(exp: Experience): HandleInventory {
  return handleInventory(exp, { revisionOf }).inventory;
}

/** QuickJS reshaper sources by `scriptRef` — server-side only, for running providers. */
export async function loadScriptSources(exp: Experience): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const decoder = new TextDecoder();
  for (const spec of Object.values(exp.providers)) {
    const { engine, scriptRef } = spec.reshaping;
    if (engine !== "QuickJS" || out.has(scriptRef)) continue;
    const bytes = await scripts.get({ __loomContent: scriptRef });
    if (bytes !== null) out.set(scriptRef, decoder.decode(bytes));
  }
  return out;
}

/** What GET serves for an Experience checkpoint; undefined for a legacy row (legacy fallback). */
export async function experienceWire(
  ckpt: CheckpointRecord,
  ownerId: string,
  locale: string
): Promise<ExperienceWire | undefined> {
  const ce = await experienceOf(ckpt);
  return ce === undefined ? undefined : wireOf(ce, ckpt, ownerId, locale);
}

/**
 * The wire for a VIEWER-facing read (public page, share, experiment, MCP App, A2UI, codegen): the
 * checkpoint's Experience compiled for them, and nothing else — no legacy `layout` rides beside
 * it. A row not yet converted is converted IN MEMORY (the migration's own rules, never
 * persisted: a read writes nothing), so every reader has one source. Only a row the converter
 * refuses has no wire; it cannot be displayed (422), as it could not be hydrated through an
 * Experience either.
 */
export async function servedWire(
  ckpt: CheckpointRecord,
  ownerId: string,
  locale: string
): Promise<ExperienceWire> {
  const ce = (await experienceOf(ckpt)) ?? (await experienceForCopy(ckpt));
  if (ce === undefined) throw new UserFacingError("this dashboard cannot be displayed", 422);
  return wireOf(ce, ckpt, ownerId, locale);
}

/**
 * What a PUBLISHED authoring blueprint serves (slice 6.2 / A4b): its production Experience
 * compiled for the page's audience, and the public handle inventory. The audience is an anonymous
 * visitor, so the compile carries NO clearance (fail-closed: a classified binding is a bare
 * placeholder, exactly as the dashboards' public pages are). The catalogue is the AUTHORING one
 * (a published draft may still hold unbound nodes). The title is the lineage's own, resolved
 * through the same batch as the labels — never the intent. Providers never leave: a Blueprint has
 * none.
 */
export function authoringWire(
  exp: Experience,
  ownerId: string,
  locale: string,
  title: string
): { blueprint: CompileResult["blueprint"]; inventory: HandleInventory; title: string } {
  const titleText: LocalizedText = { key: title, fallback: title };
  const resolve = labelResolver(exp, locale, [titleText]);
  const { blueprint, findings } = compileWith(
    exp,
    ownerId,
    "web",
    resolve,
    titleText,
    authoringCatalogFor(ownerId)
  );
  const errors = findings.filter((f) => f.severity === "error");
  if (errors.length > 0)
    console.warn(
      `[experience] authoring ${exp.experienceId}@${exp.versionHash} compiled with errors: ${errors.map((f) => `${f.code}${f.nodeId !== undefined ? `(${f.nodeId})` : ""}`).join(", ")}`
    );
  if (errors.some((f) => f.code === "tree-too-deep"))
    throw new UserFacingError("this page cannot be displayed", 500);
  return { blueprint, inventory: inventoryOf(exp), title: resolve(titleText) };
}

/**
 * What the AUTHORING PREVIEW serves (slice 6.2 / A5): the same compile as the published page
 * (`authoringWire`: anonymous audience, authoring catalogue, the lineage's title), over a COPY of
 * the version whose unbound data nodes carry a preview-only synthetic binding, so the canvas can
 * draw them with `samples`. The real inventory (the handles `POST …/hydrate` serves) is the
 * version's own; a synthetic handle is in neither the inventory nor the stored artifact.
 */
export function authoringPreviewWire(
  exp: Experience,
  ownerId: string,
  locale: string,
  title: string
): {
  blueprint: CompileResult["blueprint"];
  inventory: HandleInventory;
  title: string;
  samples: Record<string, CanonicalDataShape>;
} {
  const { experience, samples } = withPreviewBindings(exp, ownerId);
  const wire = authoringWire(experience, ownerId, locale, title);
  return { ...wire, inventory: inventoryOf(exp), samples };
}

/** The dashboard's title for a nav entry / listing: the checkpoint's own field, never a layout read. */
export async function checkpointTitle(ckpt: CheckpointRecord, fallback: string): Promise<string> {
  const ce = (await experienceOf(ckpt)) ?? (await experienceForCopy(ckpt));
  return ce === undefined ? fallback : messageOf(ce.fields.title);
}

function wireOf(
  ce: CheckpointExperience,
  ckpt: CheckpointRecord,
  ownerId: string,
  locale: string
): ExperienceWire {
  const { title, ...rest } = ce.fields;
  const titleText = toLocalizedText(title);
  // ONE translation batch serves the compile and the title.
  const resolve = labelResolver(ce.experience, locale, [titleText]);
  // `compile`'s own default Blueprint.title is `intent.objective` — the generate prompt that
  // composed this Experience, inside its content hash. That is private to whoever wrote it, not
  // every viewer this checkpoint is served to (share/public/embed/experiment all extend
  // ServedExperience). The dashboard's own title — the same field the page itself uses — takes
  // its place, resolved through the same resolver/locale/fallback as every other label.
  const { blueprint, findings } = compileWith(ce.experience, ownerId, "web", resolve, titleText);
  // A compile error degrades the Blueprint (the offending node is dropped or drawn as a
  // placeholder) — serve it, and keep the findings in the server log: they name node ids,
  // kinds and catalogue versions, never for the client. The one refusal is a tree past the depth
  // cap, whose Blueprint is empty — there is nothing to degrade to.
  const errors = findings.filter((f) => f.severity === "error");
  if (errors.length > 0)
    console.warn(
      `[experience] ${ckpt.dashboardId}@${ce.versionHash} compiled with errors: ${errors.map((f) => `${f.code}${f.nodeId !== undefined ? `(${f.nodeId})` : ""}`).join(", ")}`
    );
  if (errors.some((f) => f.code === "tree-too-deep"))
    throw new UserFacingError("this dashboard cannot be displayed", 500);
  // A catalogue captured before `filterableParams` recognised a template inside a list can hold a
  // filter whose value names a node and a field path — never a viewer's control (spec §3.3).
  const filters = withoutDependentFilters(rest.filters);
  return {
    blueprint,
    inventory: inventoryOf(ce.experience),
    dashboard: {
      title: resolve(titleText),
      ...rest,
      ...(filters !== undefined && { filters }),
    },
  };
}

// ── Writing an Experience (D5): edits are operations; every write dual-writes ──

/**
 * Legacy `LayoutOp`s (the old web's and the deterministic refine's) as loom-ui operations on
 * `exp`. Grid geometry is 0-based x/y/w/h in legacy and 1-based lines in loom-ui. A component
 * that is not a semantic node of `exp` is a `missing-node` finding, never an op.
 */
export function layoutOpsToOperations(
  exp: Experience,
  ops: LayoutOp[]
): { ops: Operation[]; findings: Finding[] } {
  const out: Operation[] = [];
  const findings: Finding[] = [];
  for (const op of ops) {
    const node = findNode(exp.root, op.componentId);
    if (node === undefined || node.kind !== "semantic") {
      findings.push({
        code: "missing-node",
        severity: "error",
        message: `component "${op.componentId}" not found`,
      });
      continue;
    }
    if (op.op === "move")
      out.push({ type: "setPlacement", nodeId: op.componentId, row: op.y + 1, column: op.x + 1 });
    else if (op.op === "resize")
      out.push({
        type: "setPlacement",
        nodeId: op.componentId,
        span: Math.min(op.w, 12 - op.x),
        row: op.y + 1,
        rowSpan: op.h,
        column: op.x + 1,
      });
    else if (op.op === "remove") out.push({ type: "removeNode", nodeId: op.componentId });
    else if (op.op === "configure") {
      // A wire body: `config` is checked before it is read, never a TypeError's 500.
      if (op.config !== null && typeof op.config === "object" && Object.keys(op.config).length > 0)
        out.push({ type: "setProps", nodeId: op.componentId, patch: op.config });
      // A retitle is the user's own text: a bare string, keyed by itself (spec §4.4, Decision
      // 10) — the same op the new web sends. The old key's translations described the OLD
      // title, so they go.
      if (op.title !== undefined)
        out.push({ type: "setLabel", nodeId: op.componentId, label: toLocalizedText(op.title) });
      if (op.priority !== undefined && node.binding !== undefined)
        out.push({
          type: "bindProvider",
          nodeId: op.componentId,
          handle: node.binding.handle,
          priority: op.priority,
        });
    } else
      findings.push({
        code: "not-an-operation",
        severity: "error",
        message: `unknown layout op "${String((op as { op?: unknown }).op)}"`,
      });
  }
  return { ops: out, findings };
}

/**
 * The dashboard fields after an edit: the filter catalogue narrowed to the widgets `exp` still
 * has (legacy's `pruneFilterCatalogue` after a remove) — a removed widget's entry goes, and a
 * filter it alone accepted with it, rather than a catalogue advertising a dimension nothing on
 * the page accepts.
 */
export function prunedFields(fields: DashboardFields, exp: Experience): DashboardFields {
  if (fields.filters === undefined) return fields;
  const ids: string[] = [];
  walk(exp.root, (n) => {
    if (n.kind === "semantic") ids.push(n.id);
  });
  const { filters: _old, ...rest } = fields;
  const filters = pruneFilterCatalogue(fields.filters, ids);
  return filters === undefined ? rest : { ...rest, filters };
}

/** Admit each op as a widget may (interpretAction), fold with `apply`, retire what nothing binds. */
export function applyOperations(
  exp: Experience,
  ops: Operation[]
): { ok: true; experience: Experience } | { ok: false; finding: Finding } {
  let cur = exp;
  for (const op of ops) {
    const verdict = interpretAction(cur, {
      type: EXPERIENCE_OP_ACTION,
      payload: op,
      widgetId: "nodeId" in op ? op.nodeId : "",
    });
    if (verdict.kind === "refused") return { ok: false, finding: verdict.finding };
    if (verdict.kind !== "experience")
      return {
        ok: false,
        finding: {
          code: "not-an-operation",
          severity: "error",
          message: "not an experience operation",
        },
      };
    const r = apply(cur, verdict.op);
    if (!r.ok) return r;
    cur = r.value;
  }
  for (const op of orphanedProviders(exp, ops)) {
    const r = apply(cur, op);
    if (!r.ok) return r;
    cur = r.value;
  }
  return { ok: true, experience: cur };
}

/** What a user sees when an edit's Experience cannot be written back to the legacy columns. */
export const LEGACY_PROJECTION_BLOCKED = "this change can't be saved to the legacy view yet";

/** The reverse projection refused: a 422 the user sees; nothing was written. */
export class LegacyProjectionBlocked extends UserFacingError {
  constructor(readonly findings: readonly Finding[]) {
    super(LEGACY_PROJECTION_BLOCKED, 422);
    this.name = "LegacyProjectionBlocked";
  }
}

/**
 * One checkpoint that IS `experience`, with its legacy `layout`/`manifest` columns projected from
 * it (the 6.1 dual-write bridge). The reverse projection is gated by `blockingFindings`: when it
 * cannot faithfully carry the Experience (e.g. `script-missing`, `shared-handle-type-mismatch`), writing the columns
 * would corrupt what the old web/TUI still reads, so the write is REFUSED — 422 with a
 * user-facing message, the findings in the server log — and nothing commits; the checkpoint
 * stays exactly as it was. (Pre-flight P16's "never refuse" is about the FORWARD direction.)
 */
export async function writeCheckpoint(input: {
  dashboardId: string;
  ownerId: string;
  kind: store.CheckpointRecord["kind"];
  label: string;
  /** The editor-only detail behind `label` (the generate prompt). */
  editorLabel?: string;
  experience: Experience;
  fields: DashboardFields;
  scripts?: Map<string, string>;
  parentCheckpointId?: string;
  expectedHeadId?: string | null;
  advanceHead?: boolean;
  /**
   * An exact COPY of a checkpoint (publish / restore / fork) passes that checkpoint's own legacy
   * columns: they already represent this Experience (it was projected from them or they from
   * it), and a copy must never be refused for a projection the source never needed.
   */
  legacy?: { layout: PublicLayoutSchema; manifest: PrivateExecutionManifest };
}): Promise<{
  info: Awaited<ReturnType<typeof store.saveCheckpoint>>;
  experience: Experience;
  layout: PublicLayoutSchema;
}> {
  const experience = seal(input.experience);
  // The scripts go in first: the projection reads them back, and the version must never be
  // written before a script its providers run.
  const putRefs: ContentRef[] = [];
  for (const [, src] of input.scripts ?? [])
    putRefs.push(await scripts.put(new TextEncoder().encode(src)));
  // A write that fails before a version row references these blobs (a refused projection, a lost
  // head race, any saveCheckpoint error) leaves them recorded by nothing, and no retention path
  // would ever collect them (`sweepOrphanVersions` starts from versions). Release them: `delete` is
  // reference-aware, so a script some other version still references is kept. A failure here is
  // logged, never allowed to replace the write's own error.
  const releasePut = (why: string): Promise<unknown> =>
    Promise.all(
      putRefs.map((ref) =>
        scripts.delete(ref).catch((err: unknown) => {
          console.warn(
            `[experience] ${input.dashboardId}: could not release script blob ${ref.__loomContent} after ${why}:`,
            err
          );
        })
      )
    );
  let legacy = input.legacy;
  if (legacy === undefined) {
    const sources = new Map([...(input.scripts ?? []), ...(await loadScriptSources(experience))]);
    const projected = experienceToArtifacts(experience, input.fields, (ref) => sources.get(ref));
    const blocking = blockingFindings(projected.findings);
    if (blocking.length > 0) {
      console.warn(
        `[experience] ${input.dashboardId}: ${input.kind} refused, the legacy columns cannot carry it: ${blocking.map((f) => `${f.code}: ${f.message}`).join("; ")}`
      );
      await releasePut("a refused write");
      throw new LegacyProjectionBlocked(blocking);
    }
    legacy = { layout: projected.layout, manifest: projected.manifest };
  }
  let info: Awaited<ReturnType<typeof store.saveCheckpoint>>;
  try {
    info = await store.saveCheckpoint({
      dashboardId: input.dashboardId,
      kind: input.kind,
      label: input.label,
      ...(input.editorLabel !== undefined && { editorLabel: input.editorLabel }),
      layout: legacy.layout,
      manifest: legacy.manifest,
      experience,
      fields: input.fields,
      ...(input.parentCheckpointId !== undefined && {
        parentCheckpointId: input.parentCheckpointId,
      }),
      ...(input.expectedHeadId !== undefined && { expectedHeadId: input.expectedHeadId }),
      ...(input.advanceHead !== undefined && { advanceHead: input.advanceHead }),
    });
  } catch (e) {
    await releasePut("a failed checkpoint write");
    throw e;
  }
  return { info, experience, layout: legacy.layout };
}

// ── Legacy heads (pre-flight P16): converted on their first write, never refused ────────

/**
 * The checkpoint's Experience, converting a legacy row on the spot when it can be converted —
 * persisted exactly as the migration would (Part G runs the same `convertLegacyRow` +
 * `persistConversion`, idempotent), inside one transaction. Undefined only for a row the
 * converter refuses (its findings are logged): the caller keeps the pre-6.1 legacy path for that
 * row, so nothing the old web can do is refused. Reads never call this — only writers.
 */
export async function ensureExperience(
  ckpt: CheckpointRecord
): Promise<CheckpointExperience | undefined> {
  const have = await experienceOf(ckpt);
  if (have !== undefined) return have;
  const converted = await convertInMemory(ckpt);
  if (converted === undefined) return undefined;
  const { row, conversion } = converted;
  const client = await appDb.connect();
  try {
    await client.query("BEGIN");
    await persistConversion(client, row, conversion);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  // A concurrent writer may have converted the row first: what the row points at now wins
  // (identical by construction — the conversion is deterministic — but never assume it).
  const fresh = await store.getCheckpoint(row.id);
  return fresh !== undefined ? experienceOf(fresh) : undefined;
}

/**
 * The checkpoint's Experience for a COPY into another dashboard (fork): converted in memory when
 * the row is legacy, never persisted — a fork must not rewrite the source dashboard's rows. The
 * scripts ride along so the copy's writer stores them. Undefined ⇔ the converter refuses the row.
 */
export async function experienceForCopy(
  ckpt: CheckpointRecord
): Promise<(CheckpointExperience & { scripts?: Map<string, string> }) | undefined> {
  const have = await experienceOf(ckpt);
  if (have !== undefined) return have;
  const converted = await convertInMemory(ckpt);
  if (converted === undefined) return undefined;
  const { conversion: c } = converted;
  // The memoized conversion is SHARED across callers (ensureExperience persists it read-only, and
  // the memo hands the same object to every reader), so a copy that a writer may keep or edit gets
  // its own: a caller mutating `scripts` or the experience cannot poison the next reader.
  return {
    experience: structuredClone(c.experience),
    fields: structuredClone(c.fields),
    versionHash: c.experience.versionHash,
    scripts: new Map(c.scripts),
  };
}

/** How many legacy rows' conversions (and refusals) are remembered. */
const CONVERSION_CACHE_SIZE = 256;

/**
 * A legacy row's conversion (read-only): the migration's rules plus a faithful reverse projection.
 * Memoized by checkpoint id — a row is immutable, and every read of an unconverted row (a public
 * page, an MCP token) would otherwise repeat 2-3 queries, the conversion and the compile. A
 * refusal is cached too, so the warn below logs once per row, not once per read.
 */
const convertedByKey = memoizeLru(convertInMemoryUncached, CONVERSION_CACHE_SIZE);

/**
 * The memo key. A row is immutable but its PARENT's `version_hash` is not (the parent can be
 * converted later, and the converter cites it), and the converter itself changes between
 * releases: key on all three, so a stale conversion — a cached refusal included — is never served
 * after either moves. Fields are NUL-joined (ids and hashes never contain one).
 */
async function convertInMemory(ckpt: CheckpointRecord) {
  const { rows } = await appDb.query<{ parent_hash: string | null }>(
    `SELECT p.version_hash AS parent_hash FROM app.checkpoints c
       LEFT JOIN app.checkpoints p ON p.id = c.parent_checkpoint_id WHERE c.id = $1`,
    [ckpt.id]
  );
  return convertedByKey(`${ckpt.id}\u0000${rows[0]?.parent_hash ?? ""}\u0000${CONVERTER_VERSION}`);
}

async function convertInMemoryUncached(
  key: string
): Promise<{ row: LegacyRow; conversion: Extract<Conversion, { ok: true }> } | undefined> {
  const [checkpointId, parentHash] = key.split("\u0000");
  const { rows } = await appDb.query<LegacyRow>(
    `SELECT ${LEGACY_ROW_COLUMNS} FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id WHERE c.id = $1`,
    [checkpointId]
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  // The parent's hash is part of the memo key (above), so the conversion cites exactly it.
  const parent = parentHash === "" ? undefined : parentHash;
  const c = convertLegacyRow(
    row,
    await intentForDashboard(appDb, row.dashboard_id, row.public_layout.title),
    parent
  );
  if (!c.ok) {
    console.warn(
      `[experience] checkpoint ${row.id} stays legacy: ${c.findings.map((f) => f.code).join(", ")}`
    );
    return undefined;
  }
  // During 6.1 every write dual-writes, so a head whose Experience cannot project BACK (e.g.
  // `shared-handle-type-mismatch`) would refuse every later edit with 422. Such a row stays
  // legacy here, where the legacy write path serves it unchanged; the batch migration (Part G)
  // decides for itself.
  const back = experienceToArtifacts(c.experience, c.fields, (ref) => c.scripts.get(ref));
  const blocked = blockingFindings(back.findings);
  if (blocked.length > 0) {
    console.warn(
      `[experience] checkpoint ${row.id} stays legacy (no faithful legacy projection): ${blocked.map((f) => f.code).join(", ")}`
    );
    return undefined;
  }
  return { row, conversion: c };
}

/**
 * A writer's NEW legacy artifacts (refine / remap / variant produce layout + manifest) as the next
 * version: diffed against the head's Experience and replayed on it, so the result's `parents` is
 * the head (lineage, pre-flight P17); from genesis when there is no base (a legacy head the
 * converter refused, or a brand-new dashboard). `ok: false` ⇒ the artifacts do not convert; the
 * caller writes legacy-only.
 */
export function reviseFromArtifacts(
  base: CheckpointExperience | undefined,
  input: {
    dashboardId: string;
    ownerId: string;
    layout: PublicLayoutSchema;
    manifest: PrivateExecutionManifest;
    intent: Intent;
    meta: Experience["meta"];
  }
):
  | { ok: true; experience: Experience; fields: DashboardFields; scripts: Map<string, string> }
  | { ok: false; findings: Finding[] } {
  // THE gate (never a hand-rolled filter): every error blocks except the spec §3.8.6 exemption.
  if (base === undefined) {
    const r = artifactsToExperience(input);
    const errors = blockingFindings(r.findings);
    // `experience` is undefined iff the ops didn't replay or conversion failed outright — both
    // blocking errors — but never trust that invariant blindly: fall back to the raw findings
    // rather than hand an undefined experience on.
    if (errors.length > 0 || r.experience === undefined)
      return { ok: false, findings: errors.length > 0 ? errors : r.findings };
    return { ok: true, experience: r.experience, fields: r.fields, scripts: r.scripts };
  }
  const d = diffArtifacts(base.experience, input);
  const errors = blockingFindings(d.findings);
  if (errors.length > 0) return { ok: false, findings: errors };
  const r = replay(base.experience, d.ops);
  if (!r.ok) return { ok: false, findings: [r.finding] };
  let experience: Experience;
  try {
    experience = seal(r.value);
  } catch (e) {
    return {
      ok: false,
      findings: [{ code: "artifact-unhashable", severity: "error", message: String(e) }],
    };
  }
  return {
    ok: true,
    experience,
    // Every field is the layout's own: a spread over the base would keep a filter catalogue the
    // new layout pruned away.
    fields: fieldsOf(input.layout),
    scripts: d.scripts,
  };
}
