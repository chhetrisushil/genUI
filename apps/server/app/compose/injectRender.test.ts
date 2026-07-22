import type { PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { registerUserWidget, unregisterUserWidget } from "./catalogue";
import { injectUserRender } from "./publicLayout";

// The serve-time enrichment: a user component's render definition is injected
// into its config (keyed on the dashboard owner) so the client can draw it;
// built-ins and other owners' types are left untouched.

const OWNER = "owner_x";

function layout(types: string[]): PublicLayoutSchema {
  return {
    blueprintId: "bp",
    title: "T",
    components: types.map((type, i) => ({
      id: `c${i}`,
      type,
      position: { x: 0, y: i, w: 3, h: 2 },
      priority: "P1" as const,
      config: { existing: true },
    })),
  };
}

describe("injectUserRender", () => {
  it("injects a declarative view at config.a2uiView for the owner's component", () => {
    registerUserWidget(OWNER, {
      type: "fancy_gauge",
      canonicalShape: "metric",
      shape: "{}",
      goodFor: "gauge",
      defaultSize: { w: 3, h: 3 },
      render: {
        kind: "declarative",
        view: { nodes: [{ id: "root", component: "Text", text: "hi" }] },
      },
    });
    try {
      const out = injectUserRender(layout(["fancy_gauge", "metric_card"]), OWNER);
      const gauge = out.components[0];
      expect(gauge.config?.a2uiView).toEqual({
        nodes: [{ id: "root", component: "Text", text: "hi" }],
      });
      expect(gauge.config?.existing).toBe(true); // preserves existing config
      // A built-in is untouched.
      expect(out.components[1].config?.a2uiView).toBeUndefined();
    } finally {
      unregisterUserWidget(OWNER, "fancy_gauge");
    }
  });

  it("injects code at config.a2uiCode for a code component", () => {
    registerUserWidget(OWNER, {
      type: "wild_widget",
      canonicalShape: "",
      static: true,
      shape: "static",
      goodFor: "custom",
      defaultSize: { w: 4, h: 2 },
      render: { kind: "code", code: "root.textContent='x'" },
    });
    try {
      const out = injectUserRender(layout(["wild_widget"]), OWNER);
      expect(out.components[0].config?.a2uiCode).toBe("root.textContent='x'");
    } finally {
      unregisterUserWidget(OWNER, "wild_widget");
    }
  });

  it("does not expose one owner's component to another owner's layout", () => {
    registerUserWidget(OWNER, {
      type: "secret_widget",
      canonicalShape: "",
      static: true,
      shape: "static",
      goodFor: "x",
      defaultSize: { w: 4, h: 2 },
      render: { kind: "code", code: "x" },
    });
    try {
      // Serving the same type for a DIFFERENT owner injects nothing.
      const out = injectUserRender(layout(["secret_widget"]), "other_owner");
      expect(out.components[0].config?.a2uiCode).toBeUndefined();
    } finally {
      unregisterUserWidget(OWNER, "secret_widget");
    }
  });

  it("returns the same layout object when nothing was injected", () => {
    const l = layout(["metric_card"]);
    expect(injectUserRender(l, OWNER)).toBe(l);
  });
});
