import { apply } from "@loomwork/ui-core";
import { describe, expect, it } from "vitest";
import { providerFor } from "./convert";
import { compiledFor, legacyFixtures } from "./fixtures.test-support";
import { boundNodeById, boundOf, manifestNodeOf, semanticNodes } from "./providerView";

// The developer view / remap / variant builder read a bound node off the Experience (slice 6.2,
// R1) instead of the legacy manifest. The Experience must give back the node the manifest had.

describe("providerView: a bound node read off the Experience", () => {
  it("returns, for every bound component, the manifest node it was converted from", async () => {
    let checked = 0;
    for (const fx of await legacyFixtures()) {
      const { experience } = (() => {
        try {
          return compiledFor(fx);
        } catch {
          return { experience: undefined };
        }
      })();
      if (experience === undefined) continue; // a fixture that must fail to convert
      for (const mn of fx.manifest.nodes) {
        const component = fx.layout.components.find((c) => c.id === mn.componentId);
        if (component?.opaqueHandle === undefined) continue;
        const bound = boundNodeById(experience, component.id);
        if (bound === undefined) continue; // a provider the converter refused (reported there)
        const back = manifestNodeOf(bound);
        expect(back.tool, `${fx.name}/${mn.id}`).toBe(mn.tool);
        expect(back.outputHandle).toBe(mn.outputHandle);
        expect(back.expectedSchemaHash).toBe(mn.expectedSchemaHash);
        expect(back.componentType).toBe(component.type);
        expect(back.priority).toBe(component.priority);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  });

  it("a static node has no provider; a bound one resolves to its own (last) step", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "views-and-static");
    if (fx === undefined) throw new Error("fixture missing");
    const { experience } = compiledFor(fx);
    const nodes = semanticNodes(experience);
    expect(boundOf(experience, nodes.find((n) => n.id === "n1") as never)).toBeUndefined();
    const rev = boundNodeById(experience, "rev");
    expect(rev?.step.toolName).toBe("sales.summary");
    expect(rev?.handle).toBe("OPQ_001");
  });

  it("remapProvider on a rebuilt provider swaps the tool and leaves the rest of the Experience alone", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "views-and-static");
    if (fx === undefined) throw new Error("fixture missing");
    const { experience } = compiledFor(fx);
    const bound = boundNodeById(experience, "rev");
    if (bound === undefined) throw new Error("rev not bound");
    const current = manifestNodeOf(bound);
    const built = providerFor({ ...current, tool: "sales.other", dependsOn: [] }, new Map());
    expect(built.spec).toBeDefined();
    const applied = apply(experience, {
      type: "remapProvider",
      handle: bound.handle,
      spec: built.spec as never,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(boundNodeById(applied.value, "rev")?.step.toolName).toBe("sales.other");
    // Every other provider is untouched.
    for (const [h, spec] of Object.entries(experience.providers))
      if (h !== bound.handle) expect(applied.value.providers[h]).toEqual(spec);
  });
});
