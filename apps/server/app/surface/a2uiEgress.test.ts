import type { CanonicalDataShape } from "@genui/shared";
import type { Blueprint } from "@loomwork/blueprint-runtime";
import { A2UI_VERSION } from "@loomwork/plugin-a2ui";
import { describe, expect, it } from "vitest";
import { GENUI_CATALOG_ID, a2uiCatalogFor } from "../compose/catalogue";
import {
  dashboardCreateSurface,
  dashboardDeleteSurface,
  dashboardSurfaceId,
  ingestDashboardAction,
} from "./a2uiEgress";

/** The compiled Blueprint a viewer is served (what `experienceWire` returns), not a stored layout. */
const blueprint = {
  _tag: "Blueprint",
  irVersion: "2.4.0",
  id: "bp@sha256:x",
  title: "Sales",
  layout: {
    type: "grid",
    id: "root",
    columns: 12,
    children: [
      {
        span: 3,
        row: 1,
        column: 1,
        node: {
          _tag: "Widget",
          id: "rev",
          kind: "Kpi",
          title: "Revenue",
          props: {},
          source: { type: "metric_card", version: "1.0.0" },
          binding: { projectionId: "loom-ui.hydration", path: "values.OPQ_001" },
        },
      },
      {
        span: 12,
        row: 3,
        column: 1,
        node: {
          _tag: "Widget",
          id: "intro",
          kind: "Note",
          props: { text: "Quarterly overview" },
          source: { type: "note", version: "1.0.0" },
        },
      },
    ],
  },
  projections: ["loom-ui.hydration"],
  projectionVersions: { "loom-ui.hydration": "1.1.0" },
} as Blueprint;

const data: Record<string, CanonicalDataShape> = {
  OPQ_001: { type: "metric", value: 4200, unit: "$" },
};

const asCreate = (m: ReturnType<typeof dashboardCreateSurface>) =>
  (
    m as {
      createSurface: {
        surfaceId: string;
        catalogId: string;
        components: unknown[];
        dataModel: Record<string, unknown>;
      };
    }
  ).createSurface;

describe("dashboardCreateSurface", () => {
  const surfaceId = dashboardSurfaceId("d1");
  const msg = dashboardCreateSurface(blueprint, data, { surfaceId, ownerId: "owner1" });
  const cs = asCreate(msg);

  it("is a versioned createSurface under the owner's catalog", () => {
    expect(msg.version).toBe(A2UI_VERSION);
    expect(cs.surfaceId).toBe("dashboard:d1");
    expect(cs.catalogId).toBe(GENUI_CATALOG_ID);
  });

  it("emits a single root Column referencing every component id", () => {
    const root = cs.components[0] as { id: string; component: string; children: string[] };
    expect(root.id).toBe("root");
    expect(root.component).toBe("Column");
    expect(root.children).toEqual(["rev", "intro"]);
    // Exactly one node has id "root" (A2UI requirement).
    expect(cs.components.filter((c) => (c as { id: string }).id === "root")).toHaveLength(1);
  });

  it("binds a data component's payload by JSON Pointer and seeds the data model", () => {
    const rev = cs.components.find((c) => (c as { id: string }).id === "rev") as {
      component: string;
      title: string;
      data: { path: string };
    };
    expect(rev.component).toBe("metric_card");
    expect(rev.title).toBe("Revenue");
    expect(rev.data).toEqual({ path: "/rev" });
    expect(cs.dataModel.rev).toEqual({ type: "metric", value: 4200, unit: "$" });
  });

  it("inlines a static note's text and does not add it to the data model", () => {
    const intro = cs.components.find((c) => (c as { id: string }).id === "intro") as {
      component: string;
      text: string;
    };
    expect(intro.component).toBe("note");
    expect(intro.text).toBe("Quarterly overview");
    expect(cs.dataModel.intro).toBeUndefined();
  });

  it("carries the Blueprint's title and no handle, tool or path", () => {
    const wire = JSON.stringify(msg);
    expect(
      (msg as { createSurface: { surfaceProperties: unknown } }).createSurface.surfaceProperties
    ).toEqual({
      agentDisplayName: "Sales",
    });
    expect(wire).not.toContain("OPQ_001");
    expect(wire).not.toContain("values.");
  });

  it("maps a missing hydration to null at the bound path", () => {
    const cs2 = asCreate(dashboardCreateSurface(blueprint, {}, { surfaceId, ownerId: "owner1" }));
    expect(cs2.dataModel.rev).toBeNull();
  });

  it("emits only component types that resolve in the referenced catalog", () => {
    // A2UI invariant: every emitted `component` must be defined in the catalog —
    // including the primitive layout vocabulary (the root Column).
    const catalog = a2uiCatalogFor("owner1");
    expect(cs.catalogId).toBe(catalog.id);
    for (const node of cs.components as { component: string }[]) {
      expect(catalog.components[node.component]).toBeDefined();
    }
  });
});

describe("dashboardDeleteSurface", () => {
  it("emits a deleteSurface for the id", () => {
    expect(dashboardDeleteSurface("dashboard:d1")).toEqual({
      version: A2UI_VERSION,
      deleteSurface: { surfaceId: "dashboard:d1" },
    });
  });
});

describe("ingestDashboardAction", () => {
  const sid = dashboardSurfaceId("d1");
  it("returns the action when it targets this surface", () => {
    const action = { surfaceId: sid, action: "refine", context: { instruction: "add a chart" } };
    expect(ingestDashboardAction(sid, { version: A2UI_VERSION, action })).toEqual(action);
  });
  it("rejects another surface or a non-action", () => {
    expect(
      ingestDashboardAction(sid, {
        version: A2UI_VERSION,
        action: { surfaceId: "other", action: "x" },
      })
    ).toBeNull();
    expect(ingestDashboardAction(sid, { version: A2UI_VERSION, error: "boom" })).toBeNull();
  });
});
