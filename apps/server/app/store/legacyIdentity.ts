import type { UIComponent, View } from "@genui/shared";
import { type Experience, type Finding, findNode, isContainer } from "@loom-ui/core";
import { canonicalJson } from "@loom/core";
import { contentAddress } from "@loom/plugin-content";
import {
  WIZARD_ROLE,
  blockingFindings,
  experienceToArtifacts,
  rewriteTemplates,
  viewContainerId,
} from "../experience/convert";
import type { Conversion, LegacyRow } from "./legacyConversion";

// ── Which legacy rows may convert without a faithful reverse projection ──────
// 6.1 refused to convert a row whose Experience the legacy columns could not carry BACK (the
// dual-write bridge would 422 every later edit). 6.3 deletes the legacy columns, so the reverse
// direction no longer matters - but "the reverse check is gone" must never mean "convert
// whatever forward produces". A reverse finding is lifted ONLY when
//   (1) its code is on LIFTABLE_REVERSE_CODES (a representational limit of the legacy COLUMNS,
//       not a statement about the Experience), AND
//   (2) `proveContentIdentity` finds NO discrepancy between the legacy row and the Experience,
//       checked directly against the row (never through the reverse projection).
// Every other blocking reverse finding keeps the row legacy (refused, named). Never by guess.

/** The reverse error codes that describe the legacy columns' limits, each with why forward is still faithful. */
export const LIFTABLE_REVERSE_CODES: ReadonlySet<string> = new Set([
  // Two components of different types bind one handle: legacy's ONE manifest node reshapes for
  // the first type only - and forward keeps exactly that node (the first), so the Experience is
  // what legacy served. The columns just cannot say it with two typed binders.
  "shared-handle-type-mismatch",
  // The component's type differs from its manifest node's `componentType`: legacy hydration
  // reshapes for the NODE's type (hydrate/transient.ts builtinReshape(node.tool, node.componentType)),
  // and forward keeps that as the Named reshaper; the reverse can only write the component's type.
  "unprojectable-reshaper",
]);

/**
 * Every way the Experience differs from the legacy row in what legacy actually served: the set of
 * components (id, type, binding), the views, and per bound handle the first manifest node's step
 * (tool, schema pin, template-rewritten arguments) and reshaper (script content address, or the
 * node's own `<tool>|<componentType>` built-in). `[]` = identical.
 */
export function proveContentIdentity(
  row: Pick<LegacyRow, "public_layout" | "private_manifest">,
  exp: Experience,
  scripts: ReadonlyMap<string, string>
): string[] {
  const out: string[] = [];
  const layout = row.public_layout;
  const comps: UIComponent[] = Array.isArray(layout.components) ? layout.components : [];
  const views: View[] = Array.isArray(layout.views) ? layout.views : [];
  const nodes = Array.isArray(row.private_manifest?.nodes) ? row.private_manifest.nodes : [];

  let semantic = 0;
  const count = (n: { kind: string; children?: unknown[] }): void => {
    if (n.kind === "semantic") semantic += 1;
    if (isContainer(n as never))
      for (const k of (n as never as { children: never[] }).children) count(k);
  };
  count(exp.root);
  if (semantic !== comps.length)
    out.push(`component count: legacy ${comps.length}, experience ${semantic}`);

  for (const c of comps) {
    const n = findNode(exp.root, c.id);
    if (n === undefined || n.kind !== "semantic") {
      out.push(`component ${c.id}: absent`);
      continue;
    }
    if (n.type !== c.type) out.push(`component ${c.id}: type ${c.type} became ${n.type}`);
    if ((n.binding?.handle ?? null) !== (c.opaqueHandle ?? null))
      out.push(
        `component ${c.id}: handle ${c.opaqueHandle ?? "none"} became ${n.binding?.handle ?? "none"}`
      );
  }
  for (const v of views) {
    const n = findNode(exp.root, viewContainerId(v.id));
    if (n === undefined || !isContainer(n)) {
      out.push(`view ${v.id}: absent`);
      continue;
    }
    if ((n.role === WIZARD_ROLE) !== (v.kind === "wizard"))
      out.push(`view ${v.id}: wizard role differs`);
  }

  const done = new Set<string>();
  for (const c of comps) {
    const handle = c.opaqueHandle;
    if (handle === undefined || done.has(handle)) continue;
    done.add(handle);
    const m = nodes.find((x) => x.outputHandle === handle); // legacy's nodeByHandle: the FIRST
    const p = exp.providers[handle];
    if (m === undefined || p === undefined) {
      out.push(`handle ${handle}: ${m === undefined ? "no manifest node" : "no provider"}`);
      continue;
    }
    const own = p.executionGraph[p.executionGraph.length - 1];
    if (own === undefined) {
      out.push(`handle ${handle}: empty execution graph`);
      continue;
    }
    if (own.stepId !== m.id || own.toolName !== m.tool)
      out.push(`handle ${handle}: step ${m.id}/${m.tool} became ${own.stepId}/${own.toolName}`);
    if (own.toolSchemaHash !== m.expectedSchemaHash)
      out.push(`handle ${handle}: schema pin differs`);
    if (canonicalJson(own.arguments) !== canonicalJson(rewriteTemplates(m.params)))
      out.push(`handle ${handle}: arguments differ`);
    const script = m.reshape?.script;
    if (script !== undefined && script !== "") {
      const ref = contentAddress(new TextEncoder().encode(script));
      if (
        p.reshaping.engine !== "QuickJS" ||
        p.reshaping.scriptRef !== ref ||
        scripts.get(ref) !== script
      )
        out.push(`handle ${handle}: reshape script differs`);
    } else if (
      p.reshaping.engine !== "Named" ||
      p.reshaping.scriptRef !== `${m.tool}|${m.componentType}`
    ) {
      out.push(`handle ${handle}: built-in reshaper differs`);
    }
  }
  return out;
}

export type ConversionVerdict =
  | {
      kind: "convert";
      /** Reverse findings that were lifted (named, with the identity proof behind them). */
      lifted: Finding[];
    }
  | { kind: "refuse"; findings: Finding[] };

/**
 * The migration's / verify's ONE decision on a row that converted forward. Shared so
 * `migrate:dashboards` and `--verify` cannot disagree.
 */
export function judgeConversion(
  row: Pick<LegacyRow, "public_layout" | "private_manifest">,
  c: Extract<Conversion, { ok: true }>
): ConversionVerdict {
  const back = experienceToArtifacts(c.experience, c.fields, (ref) => c.scripts.get(ref));
  const blocked = blockingFindings(back.findings);
  if (blocked.length === 0) return { kind: "convert", lifted: [] };
  const hard = blocked.filter((f) => !LIFTABLE_REVERSE_CODES.has(f.code));
  if (hard.length > 0) return { kind: "refuse", findings: [...c.findings, ...hard] };
  const diff = proveContentIdentity(row, c.experience, c.scripts);
  if (diff.length > 0)
    return {
      kind: "refuse",
      findings: [
        ...c.findings,
        ...blocked,
        ...diff.map((d): Finding => ({ code: "identity-unproven", severity: "error", message: d })),
      ],
    };
  return { kind: "convert", lifted: blocked.map((f) => ({ ...f, severity: "warn" as const })) };
}
