import { createHmac } from "node:crypto";
import { messageOf } from "@genui/i18n";
import {
  type CanonicalDataShape,
  type ExperienceWire,
  type TranslatableText,
  pruneFilterCatalogue,
  withoutDependentFilters,
} from "@genui/shared";
import type { ContentRef } from "@loomwork/plugin-content";
import {
  type CompileResult,
  type Experience,
  type Finding,
  type LocalizedText,
  type Operation,
  type SemanticCatalog,
  type Surface,
  apply,
  compile,
  isContainer,
  rebuild,
  walk,
} from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import {
  HYDRATION_PROJECTION_ID,
  HYDRATION_PROJECTION_VERSION,
  type HandleInventory,
  type RevisionFn,
  handleInventory,
} from "@loomwork/ui-hydration";
import { EXPERIENCE_OP_ACTION, interpretAction, orphanedProviders } from "@loomwork/ui-planner";
import { authoringCatalogFor } from "../authoring/catalog";
import { withPreviewBindings } from "../authoring/preview";
import { widgetEntryFor } from "../compose/catalogue";
import { ArchivedCheckpoint, UserFacingError } from "../errors";
import { catalogFor } from "../experience/catalog";
import type { DashboardFields } from "../experience/convert";
import { toLocalizedText } from "../experience/text";
import { hydrationRevisionKey, placeholderAliasKey } from "../http/auth";
import * as store from "../store/dashboards";
import type { CheckpointRecord } from "../store/dashboards";
import { getVersion } from "../store/experiences";
import { scripts } from "../wiring";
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

/**
 * The checkpoint's Experience, or undefined for an ARCHIVED row (`version_hash IS NULL`, or a
 * version with no fields beside it): nothing converts it on the fly any more (6.3 D1b), so it has
 * no Experience and the callers answer 410 archived (`ArchivedCheckpoint`) or omit the wire.
 */
export async function experienceOf(
  ckpt: CheckpointRecord
): Promise<CheckpointExperience | undefined> {
  if (ckpt.versionHash === undefined || ckpt.fields === undefined) return undefined;
  const experience = await getVersion(ckpt.versionHash);
  return { experience, fields: ckpt.fields, versionHash: ckpt.versionHash };
}

/** The checkpoint's Experience, or `ArchivedCheckpoint` (410) for an archived row. */
export async function requireExperience(ckpt: CheckpointRecord): Promise<CheckpointExperience> {
  const ce = await experienceOf(ckpt);
  if (ce === undefined) throw new ArchivedCheckpoint();
  return ce;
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
 * titles and text props, plus the dashboard's own title — read from the Experience. Empty for an
 * archived row. The content-extraction scripts (`i18n:extract-content`, `i18n:spec`) read this.
 */
export async function checkpointText(ckpt: CheckpointRecord): Promise<TranslatableText[]> {
  const ce = await experienceOf(ckpt);
  return ce === undefined
    ? []
    : translatableOf([...collectLocalized(ce.experience), toLocalizedText(ce.fields.title)]);
}

/**
 * A label resolver over ONE `resolveTranslations` batch per compile (key → text). A label whose
 * key IS its text was a bare string, so it falls back to a lookup by that text alone. `extra`
 * joins the batch: the dashboard title, which is a field beside the tree.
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

/** What GET serves for an Experience checkpoint; undefined for an archived row (no wire). */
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
 * checkpoint's Experience compiled for them, and nothing else. An archived row has no wire and
 * answers 410 `{ archived: true }` (`ArchivedCheckpoint`) - never a 500 and never legacy bytes.
 */
export async function servedWire(
  ckpt: CheckpointRecord,
  ownerId: string,
  locale: string
): Promise<ExperienceWire> {
  return wireOf(await requireExperience(ckpt), ckpt, ownerId, locale);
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
  const ce = await experienceOf(ckpt);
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

// ── Writing an Experience: an edit is operations; a write is one sealed version ──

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

/**
 * One checkpoint that IS `experience`. Since 6.3 D1b it writes ONLY the new format: the sealed
 * version and the dashboard's fields. The legacy `layout`/`manifest` columns are not projected, not
 * written and not read (the projection and its 422 `LegacyProjectionBlocked` refusal are gone).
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
}): Promise<{
  info: Awaited<ReturnType<typeof store.saveCheckpoint>>;
  experience: Experience;
}> {
  const experience = seal(input.experience);
  // The scripts go in first: the version must never be written before a script its providers run.
  const putRefs: ContentRef[] = [];
  for (const [, src] of input.scripts ?? [])
    putRefs.push(await scripts.put(new TextEncoder().encode(src)));
  // A write that fails before a version row references these blobs (a lost head race, any
  // saveCheckpoint error) leaves them recorded by nothing, and no retention path would ever collect
  // them (`sweepOrphanVersions` starts from versions). Release them: `delete` is reference-aware, so
  // a script some other version still references is kept. A failure here is logged, never allowed to
  // replace the write's own error.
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
  let info: Awaited<ReturnType<typeof store.saveCheckpoint>>;
  try {
    info = await store.saveCheckpoint({
      dashboardId: input.dashboardId,
      kind: input.kind,
      label: input.label,
      ...(input.editorLabel !== undefined && { editorLabel: input.editorLabel }),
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
  return { info, experience };
}
