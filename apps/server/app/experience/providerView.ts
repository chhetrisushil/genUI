// apps/server/app/experience/providerView.ts
import {
  type Experience,
  type MCPToolNode,
  type ProviderSpec,
  type SemanticNode,
  walk,
} from "@loom-ui/core";
import type { ManifestNode } from "../compose/manifest";
import { unrewriteTemplates } from "./convert";

// ── A bound node, read straight off the Experience ───────────────────────────
// The developer view (`authoringView`), remap and the widget-variant builder used to read the
// legacy `layout`/`manifest` columns. They read the Experience instead (slice 6.2, R1): a bound
// semantic node, the provider its handle names, and that provider's OWN step — the last of its
// execution graph (graph order puts a node's own step after the dependencies it inlines).
// Server-side only: it names tools, parameters and scripts, so it must never reach a viewer.

export interface BoundNode {
  node: SemanticNode;
  handle: string;
  spec: ProviderSpec;
  /** The provider's own step — the tool call that produces this node's data. */
  step: MCPToolNode;
}

/** The semantic nodes of `exp`, in document order. */
export function semanticNodes(exp: Experience): SemanticNode[] {
  const out: SemanticNode[] = [];
  walk(exp.root, (n) => {
    if (n.kind === "semantic") out.push(n);
  });
  return out;
}

/** `node`'s binding resolved to its provider; undefined for a static node or an undeclared handle. */
export function boundOf(exp: Experience, node: SemanticNode): BoundNode | undefined {
  if (node.binding === undefined) return undefined;
  const handle = node.binding.handle;
  const spec = exp.providers[handle];
  const step = spec?.executionGraph[spec.executionGraph.length - 1];
  return spec === undefined || step === undefined ? undefined : { node, handle, spec, step };
}

/** The bound node whose component id is `componentId`. */
export function boundNodeById(exp: Experience, componentId: string): BoundNode | undefined {
  const node = semanticNodes(exp).find((n) => n.id === componentId);
  return node === undefined ? undefined : boundOf(exp, node);
}

/**
 * The manifest-shaped description of a bound node's own step — what `resolveParams` and the
 * `providerFor` constructor take. `script` is the QuickJS source of its reshaper, when it has one.
 */
export function manifestNodeOf(b: BoundNode, script?: string): ManifestNode {
  return {
    id: b.step.stepId,
    componentId: b.node.id,
    componentType: b.node.type,
    outputHandle: b.handle,
    tool: b.step.toolName,
    params: unrewriteTemplates(b.step.arguments) as Record<string, unknown>,
    dependsOn: [...b.step.dependsOn],
    expectedSchemaHash: b.step.toolSchemaHash,
    reshape: script !== undefined && script !== "" ? { script } : {},
    priority: b.node.binding?.priority ?? "P1",
    ...(b.step.overridable !== undefined &&
      b.step.overridable.length > 0 && { filterable: [...b.step.overridable] }),
  };
}
