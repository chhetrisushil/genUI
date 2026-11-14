import type { ExperienceWire, ServedExperience } from "@genui/shared";
import type { Blueprint, Layout, Widget } from "@loomwork/blueprint-runtime";

/** The wire a response carries, or null for a legacy-only response (no Experience yet). */
export function wireOf(r: ServedExperience): ExperienceWire | null {
  return r.blueprint !== undefined && r.inventory !== undefined && r.dashboard !== undefined
    ? { blueprint: r.blueprint, inventory: r.inventory, dashboard: r.dashboard }
    : null;
}

/** Every widget in a Blueprint, in document order. */
export function widgetsOf(blueprint: Blueprint): Widget[] {
  const out: Widget[] = [];
  const walk = (layout: Layout): void => {
    for (const child of layout.children) {
      const node = "node" in child ? child.node : child;
      if ("kind" in node) out.push(node as Widget);
      else walk(node as Layout);
    }
  };
  walk(blueprint.layout);
  return out;
}
