// apps/server/app/store/migrations/legacy/reverse.ts
// FROZEN (6.3 E1): the A1 reverse converter, moved out of `authoring/`. Never extend.
import type { SourceKind } from "@genui/shared";
import type { Experience, ExperienceNode, Finding } from "@loom-ui/core";
import { toMessageLike } from "../../../experience/text";
import { isLocalizedText } from "../../../experience/text";
import { type LegacySidecar, typeInfoOf } from "./forward";
import type { LegacyBlueprint, LegacyLayoutNode, LegacyProviderSpec } from "./model";
import { err } from "./nodes";
import { providerBack } from "./provider";

// ── Experience → authoring Blueprint ─────────────────────────────────────────
// The migration's content-identity PROOF and the tests only — NEVER a runtime reader (plan A1).
// It inverts `blueprintToExperience` given the sidecar the forward pass returned. What an
// Experience can say that an authoring Blueprint cannot (container title/role/owner, any
// placement, step `kind`/`overridable`, JSONPath reshapers) is an error finding, not a silent drop.

export interface ReverseContext {
  sidecar: LegacySidecar;
  ownerId?: string | undefined;
  /** The inverse of the forward order-key remap (new → old). */
  orderKeysBack?: ReadonlyMap<string, string> | undefined;
  /** QuickJS content address → source (read back from the content store by the migration). */
  scripts: (address: string) => string | undefined;
}

export interface ReverseResult {
  blueprint: LegacyBlueprint | undefined;
  findings: Finding[];
}

export function invertRemap(map: ReadonlyMap<string, string> | undefined): Map<string, string> {
  return new Map([...(map ?? [])].map(([from, to]) => [to, from]));
}

export function experienceToBlueprint(exp: Experience, ctx: ReverseContext): ReverseResult {
  const findings: Finding[] = [];
  try {
    const types = typeInfoOf(ctx.ownerId);
    const unorder = (o: string): string => ctx.orderKeysBack?.get(o) ?? o;
    const node = (n: ExperienceNode): LegacyLayoutNode => {
      if (n.kind === "container") {
        for (const k of ["title", "role", "owner", "row", "rowSpan", "column"] as const)
          if (n[k] !== undefined)
            findings.push(
              err("container-not-representable", `container "${n.id}" carries ${k}`, n.id)
            );
        return {
          id: n.id,
          order: unorder(n.order),
          kind: "container",
          direction: n.direction,
          span: n.span,
          ...(n.gap !== undefined && { gap: n.gap }),
          children: n.children.map(node),
        };
      }
      for (const k of ["row", "rowSpan", "column"] as const)
        if (n[k] !== undefined)
          findings.push(err("placement-not-representable", `node "${n.id}" carries ${k}`, n.id));
      if (n.projection !== undefined)
        findings.push(
          err("projection-not-representable", `node "${n.id}" binds a projection`, n.id)
        );
      const info = types.get(n.type);
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(n.props))
        props[k] = info?.textProps.has(k) && isLocalizedText(v) ? toMessageLike(v) : v;
      if (n.label !== undefined) props.title = toMessageLike(n.label);
      return {
        id: n.id,
        order: unorder(n.order),
        kind: "widget",
        span: n.span,
        component: { name: n.type, version: n.typeVersion },
        props,
        ...(n.binding !== undefined && {
          binding: { opaqueHandle: n.binding.handle, priority: n.binding.priority },
        }),
      };
    };
    const layout = node(exp.root);
    const providers: Record<string, LegacyProviderSpec> = {};
    for (const [handle, spec] of Object.entries(exp.providers)) {
      const back = providerBack(spec, ctx.scripts);
      findings.push(...back.findings);
      if (back.spec !== undefined) providers[handle] = back.spec;
    }
    if (findings.some((f) => f.severity === "error")) return { blueprint: undefined, findings };
    return {
      blueprint: {
        blueprintId: ctx.sidecar.blueprintId,
        versionHash: ctx.sidecar.versionHash,
        parents: [...ctx.sidecar.parents],
        layout,
        providers,
        vocabularyFloor: ctx.sidecar.vocabularyFloor,
        meta: {
          author: exp.meta.author,
          createdAt: exp.meta.createdAt,
          sourceKind: exp.meta.sourceKind as SourceKind,
        },
      },
      findings,
    };
  } catch (e) {
    return {
      blueprint: undefined,
      findings: [
        ...findings,
        err("convert-failed", `reverse failed: ${e instanceof Error ? e.message : String(e)}`),
      ],
    };
  }
}
