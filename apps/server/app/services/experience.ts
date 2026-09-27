import { createHmac } from "node:crypto";
import type { ExperienceWire, TranslatableText } from "@genui/shared";
import {
  type CompileResult,
  type Experience,
  type LocalizedText,
  type Surface,
  compile,
  isContainer,
  rebuild,
  walk,
} from "@loom-ui/core";
import {
  HYDRATION_PROJECTION_ID,
  HYDRATION_PROJECTION_VERSION,
  type HandleInventory,
  type RevisionFn,
  handleInventory,
} from "@loom-ui/hydration";
import { widgetEntryFor } from "../compose/catalogue";
import { catalogFor } from "../experience/catalog";
import type { DashboardFields } from "../experience/convert";
import { toLocalizedText } from "../experience/text";
import { hydrationRevisionKey } from "../http/auth";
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

/**
 * One `resolveTranslations` batch per compile: the same key → text lookup `localizeLayout`
 * uses. A label whose key IS its text was a bare string, so it is looked up by text alone.
 * `extra` joins the batch — the dashboard title, which is a field beside the tree.
 */
export function labelResolver(
  exp: Experience,
  locale: string,
  extra: readonly LocalizedText[] = []
): (l: LocalizedText) => string {
  const items: TranslatableText[] = [...collectLocalized(exp), ...extra].map((l) => ({
    text: l.fallback,
    origin: "authored",
    ...(l.key !== l.fallback && { key: l.key }),
  }));
  const map = resolveTranslations(items, locale);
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

export function compileForViewer(
  exp: Experience,
  ownerId: string,
  locale: string,
  surface: Surface
): CompileResult {
  return compileWith(exp, ownerId, surface, labelResolver(exp, locale));
}

function compileWith(
  exp: Experience,
  ownerId: string,
  surface: Surface,
  resolveLabel: (l: LocalizedText) => string
): CompileResult {
  return compile(withUserRender(exp, ownerId), {
    surface,
    catalog: catalogFor(ownerId),
    hydrationProjectionId: HYDRATION_PROJECTION_ID,
    hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
    resolveLabel,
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
  if (ce === undefined) return undefined;
  const { title, ...rest } = ce.fields;
  const titleText = toLocalizedText(title);
  // ONE translation batch serves the compile and the title.
  const resolve = labelResolver(ce.experience, locale, [titleText]);
  const { blueprint } = compileWith(ce.experience, ownerId, "web", resolve);
  return {
    blueprint,
    inventory: inventoryOf(ce.experience),
    dashboard: { title: resolve(titleText), ...rest },
  };
}
