import { isLocalizedValue } from "@genui/i18n";
import type { Experience, Finding } from "@loom-ui/core";
import {
  type ForwardContext,
  type ForwardResult,
  blockingFindings,
  blueprintToExperience,
} from "./forward";
// apps/server/app/store/migrations/legacy/roundtrip.ts
// FROZEN (6.3 E1): the A1 identity proof, moved out of `authoring/`. Never extend.
import { LegacyBlueprint, type LegacyLayoutNode, legacyStableStringify } from "./model";
import { experienceToBlueprint, invertRemap } from "./reverse";

// ── The content-identity proof (plan §4.3), pure half ────────────────────────
// `canonBlueprint(B)` is the comparison form: the old `blueprintArtifact` (blueprintId, sorted
// parents, layout, providers, vocabularyFloor) with the CLOSED list of normalisations applied to
// both sides. Nothing else may differ; `proveIdentity` reports every path that does.

/** The closed list (README.md "Round-trip differences"), applied identically to B and R(F(B)). */
export const NORMALISATIONS = [
  "sibling arrays are compared in RENDER order: sorted by (order key, node id), as loom-ui compiles them",
  "a localized message whose key equals its defaultMessage equals the bare string (same key, same text)",
  "reshaping.engine is the meaning the runtime gave it: scriptRef non-empty ⇒ QuickJS, empty ⇒ JSONPath",
] as const;

function canonMessage(m: unknown): unknown {
  if (isLocalizedValue(m) && m.key === m.defaultMessage && m.params === undefined)
    return m.defaultMessage;
  return m;
}

function canonLayout(n: LegacyLayoutNode): unknown {
  if (n.kind === "container")
    return {
      ...n,
      children: n.children
        .map(canonLayout)
        .map((c, i) => ({
          c,
          o: (n.children[i] as LegacyLayoutNode).order,
          id: (n.children[i] as LegacyLayoutNode).id,
        }))
        .sort((a, b) => (a.o < b.o ? -1 : a.o > b.o ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((x) => x.c),
    };
  const props: Record<string, unknown> = { ...n.props };
  if ("title" in props) props.title = canonMessage(props.title);
  if ("text" in props) props.text = canonMessage(props.text);
  return { ...n, props };
}

export function canonBlueprint(bp: LegacyBlueprint): string {
  return legacyStableStringify({
    blueprintId: bp.blueprintId,
    parents: [...bp.parents].sort(),
    layout: canonLayout(bp.layout),
    providers: Object.fromEntries(
      Object.entries(bp.providers).map(([h, p]) => [
        h,
        {
          ...p,
          reshaping: {
            engine: p.reshaping.scriptRef !== "" ? "QuickJS" : "JSONPath",
            scriptRef: p.reshaping.scriptRef,
          },
        },
      ])
    ),
    vocabularyFloor: bp.vocabularyFloor,
  });
}

/** The differing top-level planes (and node ids) between two canon forms; [] iff identical. */
export function diffPlanes(a: LegacyBlueprint, b: LegacyBlueprint): string[] {
  const out: string[] = [];
  const pa = JSON.parse(canonBlueprint(a)) as Record<string, unknown>;
  const pb = JSON.parse(canonBlueprint(b)) as Record<string, unknown>;
  for (const k of new Set([...Object.keys(pa), ...Object.keys(pb)]))
    if (legacyStableStringify(pa[k]) !== legacyStableStringify(pb[k])) out.push(k);
  return out;
}

export interface IdentityProof {
  /** True iff the conversion has no blocking finding, the Experience was built, and R(F(B)) matches B modulo the closed list. */
  ok: boolean;
  forward: ForwardResult;
  back: LegacyBlueprint | undefined;
  findings: Finding[];
  /** The planes of B that R(F(B)) does not reproduce (empty when ok). */
  differences: string[];
}

/**
 * F then R, and the comparison. `scripts` are read from the forward pass's own map by default; the
 * migration passes a reader over the CONTENT STORE instead so the proof compares the stored bytes.
 */
export function proveIdentity(
  bp: LegacyBlueprint,
  ctx: ForwardContext,
  readScript?: (address: string) => string | undefined
): IdentityProof {
  const forward = blueprintToExperience(bp, ctx);
  const findings = [...forward.findings];
  if (forward.experience === undefined || forward.sidecar === undefined)
    return { ok: false, forward, back: undefined, findings, differences: ["experience"] };
  const reverse = experienceToBlueprint(forward.experience, {
    sidecar: forward.sidecar,
    ownerId: ctx.ownerId,
    orderKeysBack: invertRemap(ctx.orderKeys),
    scripts: readScript ?? ((a) => forward.scripts.get(a)),
  });
  findings.push(...reverse.findings);
  if (reverse.blueprint === undefined)
    return { ok: false, forward, back: undefined, findings, differences: ["reverse"] };
  const differences = diffPlanes(LegacyBlueprint.parse(bp), reverse.blueprint);
  return {
    ok: blockingFindings(findings).length === 0 && differences.length === 0,
    forward,
    back: reverse.blueprint,
    findings,
    differences,
  };
}

export type { Experience };
