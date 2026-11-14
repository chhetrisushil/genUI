// apps/server/app/authoring/ingest.ts
import {
  INGEST_COMPONENTS,
  type IRNode,
  type IngestComponent,
  type IngestIR,
  inferComponent,
} from "@genui/shared";
import type { ContainerNode, ExperienceNode, SemanticNode } from "@loomwork/ui-core";
import { orderKeyBetween } from "@loomwork/ui-core";
import { TYPE_VERSION } from "../experience/catalog";
import { orderSaltFor } from "./orderKeys";

// ── IR → an Experience root (slice 6.2 / A4b, user ruling U1) ────────────────
// The ingest pipeline is unchanged (Figma stays deterministic, prd/prompt go through the model with
// the heuristic fallback, screenshot through vision): only its OUTPUT changes. The IR becomes the
// ROOT of a genesis Experience — containers, and UNBOUND semantic nodes labelled by the slot's
// semantic label, no providers (data wiring is a later step). Node ids are minted by pre-order
// index exactly as the old `irToBlueprint` did, so the same IR always yields the same tree; the
// sibling ORDER KEYS are salted by the author (loom-ui U4) so two authors minting into the same
// gap never collide.

export interface IrToRootOptions {
  /** The authenticated principal; salts the order keys. */
  author: string;
}

/** The genesis root an IR describes. Pure and deterministic given (ir, author). */
export function irToRoot(ir: IngestIR, opts: IrToRootOptions): ContainerNode {
  let counter = 0;
  const nextId = (): string => {
    const id = counter === 0 ? "root" : `n${counter}`;
    counter++;
    return id;
  };
  const salt = orderSaltFor(opts.author);
  const isContainer = (n: IRNode): n is Extract<IRNode, { kind: "container" }> =>
    n.kind === "container";

  /** Sibling order keys, ascending, one per child. */
  const keysFor = (count: number): string[] => {
    const keys: string[] = [];
    for (let i = 0; i < count; i++)
      keys.push(orderKeyBetween(i === 0 ? null : (keys[i - 1] as string), null, salt));
    return keys;
  };

  const build = (node: IRNode, order: string): ExperienceNode => {
    const id = nextId();
    if (isContainer(node)) {
      const keys = keysFor(node.children.length);
      const children = node.children.map((c, i) => build(c, keys[i] as string));
      const container: ContainerNode = {
        id,
        order,
        kind: "container",
        direction: node.direction,
        span: node.span ?? 12,
        children,
      };
      return container;
    }
    const type = (
      node.component && INGEST_COMPONENTS.includes(node.component as IngestComponent)
        ? node.component
        : inferComponent(node.label)
    ) as string;
    // A bare string label is `key = text`, the catalogue's own keying.
    const semantic: SemanticNode = {
      id,
      order,
      kind: "semantic",
      type,
      typeVersion: TYPE_VERSION,
      span: node.span ?? 6,
      label: { key: node.label, fallback: node.label },
      props: node.role !== undefined ? { role: node.role } : {},
    };
    return semantic;
  };

  const rootIr: Extract<IRNode, { kind: "container" }> = isContainer(ir.root)
    ? ir.root
    : { kind: "container", direction: "grid", children: [ir.root] };
  const root = build(rootIr, orderKeyBetween(null, null, salt)) as ContainerNode;
  return root;
}
