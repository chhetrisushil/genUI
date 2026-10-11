// FROZEN (6.3 E1): the IR -> legacy Blueprint mapper, vendored from `@genui/shared` (`irToBlueprint`).
// Its only caller is `fixtures.test-support.ts` (the golden corpus is built from IRs). Never extend.
import {
  INGEST_COMPONENTS,
  type IRContainer,
  type IRNode,
  type IngestComponent,
  type IngestIR,
  type SourceKind,
  inferComponent,
  orderKeyBetween,
} from "@genui/shared";
import type { LegacyBlueprint, LegacyLayoutNode, LegacyVocabularyFloor } from "./model";

function isIRContainer(n: IRNode): n is IRContainer {
  return n.kind === "container";
}

/**
 * Map an IR onto an authoring Blueprint layout: containers become container
 * nodes, slots become UNBOUND widget nodes carrying the semantic label as their
 * title. Node ids are minted deterministically by pre-order index so the same IR
 * always yields the same tree (stable hashing + tests). No providers — data
 * wiring is a later step.
 */
export function irToLegacyBlueprint(
  ir: IngestIR,
  opts: { blueprintId: string; author: string; sourceKind: SourceKind; createdAt: string }
): Omit<LegacyBlueprint, "versionHash"> {
  let counter = 0;
  const usedComponents = new Set<string>();
  const nextId = () => {
    const id = counter === 0 ? "root" : `n${counter}`;
    counter++;
    return id;
  };

  const build = (node: IRNode, index: number): LegacyLayoutNode => {
    if (isIRContainer(node)) {
      const id = nextId();
      const children = node.children.map((c, i) => build(c, i));
      return {
        id,
        order: keyFor(index),
        kind: "container",
        direction: node.direction,
        span: node.span ?? 12,
        children,
      };
    }
    const id = nextId();
    const component = (
      node.component && INGEST_COMPONENTS.includes(node.component as IngestComponent)
        ? node.component
        : inferComponent(node.label)
    ) as string;
    usedComponents.add(component);
    return {
      id,
      order: keyFor(index),
      kind: "widget",
      span: node.span ?? 6,
      component: { name: component, version: "1.0.0" },
      props: { title: node.label, ...(node.role && { role: node.role }) },
    };
  };

  // Assign sibling order keys by index so siblings sort in IR order.
  const keys: string[] = [];
  function keyFor(index: number): string {
    while (keys.length <= index) {
      keys.push(orderKeyBetween(keys.length > 0 ? keys[keys.length - 1] : null, null));
    }
    return keys[index];
  }

  const rootContainer: IRContainer = isIRContainer(ir.root)
    ? ir.root
    : { kind: "container", direction: "grid", children: [ir.root] };
  const layout = build(rootContainer, 0);

  const components: LegacyVocabularyFloor["components"] = [...usedComponents].map((name) => ({
    name,
    version: "1.0.0",
  }));
  return {
    blueprintId: opts.blueprintId,
    parents: [],
    layout,
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components },
    meta: { author: opts.author, createdAt: opts.createdAt, sourceKind: opts.sourceKind },
  };
}
