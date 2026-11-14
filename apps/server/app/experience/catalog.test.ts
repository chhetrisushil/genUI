import { compile, genesis, loomCatalogFor, validateExperience } from "@loomwork/ui-core";
import { HYDRATION_PROJECTION_ID, HYDRATION_PROJECTION_VERSION } from "@loomwork/ui-hydration";
import { describe, expect, it } from "vitest";
import { registerUserWidget, unregisterUserWidget } from "../compose/catalogue";
import {
  GENUI_CHROME_PROPS,
  GENUI_CONTROLS_KIND,
  GENUI_FORM_KIND,
  TYPE_VERSION,
  catalogFor,
  kindForShape,
} from "./catalog";

describe("genUI's semantic catalogue", () => {
  it("lists every built-in widget type at one version, on web and terminal", () => {
    const cat = catalogFor(undefined);
    const names = cat.entries.map((e) => e.name).sort();
    expect(names).toEqual([
      "bar_chart",
      "controls",
      "data_table",
      "form",
      "metric_card",
      "note",
      "status_card",
      "timeseries_chart",
    ]);
    for (const e of cat.entries) {
      expect(e.version).toBe(TYPE_VERSION);
      expect(Object.keys(e.surfaces).sort()).toEqual(["terminal", "web"]);
    }
  });

  it("resolves to a valid loom catalogue on both surfaces (no contract conflicts)", () => {
    const cat = catalogFor(undefined);
    expect(loomCatalogFor(cat, "web").findings).toEqual([]);
    expect(loomCatalogFor(cat, "terminal").findings).toEqual([]);
    const kinds = loomCatalogFor(cat, "web")
      .catalog.entries.map((e) => e.kind)
      .sort();
    expect(kinds).toEqual(
      [
        "BarChart",
        GENUI_CONTROLS_KIND,
        GENUI_FORM_KIND,
        "Kpi",
        "Note",
        "StatusCard",
        "Table",
        "TimeSeries",
      ].sort()
    );
  });

  it("declares genUI's chrome props on every kind and the display projections where they apply", () => {
    const web = loomCatalogFor(catalogFor(undefined), "web").catalog.entries;
    const byKind = new Map(web.map((e) => [e.kind, e.props]));
    for (const props of byKind.values()) expect(props).toContain("role");
    expect(byKind.get("Table")).toContain("hiddenColumns");
    expect(byKind.get("TimeSeries")).toContain("hiddenSeries");
    expect(byKind.get("Kpi")).not.toContain("hiddenColumns");
  });

  it("is per owner: a registered user component appears only in that owner's catalogue", () => {
    registerUserWidget("alice", {
      type: "gauge",
      canonicalShape: "metric",
      shape: "",
      goodFor: "",
      defaultSize: { w: 3, h: 2 },
      render: { kind: "declarative", view: { nodes: [] } } as never,
    });
    try {
      expect(catalogFor("alice").entries.some((e) => e.name === "gauge")).toBe(true);
      expect(catalogFor("bob").entries.some((e) => e.name === "gauge")).toBe(false);
      expect(catalogFor("alice").id).toBe("genui.widgets.v1/alice");
      // A data-bound user component draws through A2UIView with the widget's data as its value.
      const gauge = catalogFor("alice").entries.find((e) => e.name === "gauge");
      expect(gauge?.binding).toBe("required");
      expect(gauge?.surfaces.web).toMatchObject({ kind: "A2UIView" });
      expect(loomCatalogFor(catalogFor("alice"), "web").findings).toEqual([]);
    } finally {
      unregisterUserWidget("alice", "gauge");
    }
  });

  it("compiles a note with a LocalizedText text prop to display text", () => {
    const cat = catalogFor(undefined);
    const exp = genesis({
      experienceId: "d1",
      intent: { objective: "p", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "test" },
      root: {
        id: "root",
        order: "V",
        kind: "container",
        direction: "grid",
        span: 12,
        children: [
          {
            id: "n1",
            order: "V",
            kind: "semantic",
            type: "note",
            typeVersion: TYPE_VERSION,
            span: 12,
            props: { text: { key: "note.n1", fallback: "Hello" }, role: "why" },
          },
        ],
      },
    });
    expect(validateExperience(exp, cat, "web").ok).toBe(true);
    const { blueprint, ok } = compile(exp, {
      surface: "web",
      catalog: cat,
      hydrationProjectionId: HYDRATION_PROJECTION_ID,
      hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
      resolveLabel: (l) => `[${l.fallback}]`,
    });
    expect(ok).toBe(true);
    expect(JSON.stringify(blueprint)).toContain('"text":"[Hello]"');
  });

  it("maps each canonical shape to its loom-ui kind and an unknown shape to undefined", () => {
    expect(kindForShape("timeseries")).toBe("TimeSeries");
    expect(kindForShape("bars")).toBe("BarChart");
    expect(kindForShape("metric")).toBe("Kpi");
    expect(kindForShape("table")).toBe("Table");
    expect(kindForShape("status")).toBe("StatusCard");
    expect(kindForShape("no_such_shape")).toBeUndefined();
    expect(kindForShape("toString")).toBeUndefined();
  });

  it("declares every genUI chrome prop on every kind, user components included", () => {
    registerUserWidget("carol", {
      type: "sandboxed",
      canonicalShape: "metric",
      shape: "",
      goodFor: "",
      defaultSize: { w: 3, h: 2 },
      render: { kind: "sandbox", code: "" } as never,
    });
    try {
      for (const surface of ["web", "terminal"] as const) {
        for (const e of loomCatalogFor(catalogFor("carol"), surface).catalog.entries) {
          for (const p of GENUI_CHROME_PROPS) expect(e.props).toContain(p);
        }
      }
    } finally {
      unregisterUserWidget("carol", "sandboxed");
    }
  });

  it("refuses a data-bound widget whose canonical shape has no loom-ui kind", () => {
    registerUserWidget("dave", {
      type: "mystery",
      canonicalShape: "no_such_shape",
      shape: "",
      goodFor: "",
      defaultSize: { w: 3, h: 2 },
    });
    try {
      expect(() => catalogFor("dave")).toThrow(
        'widget "mystery" has no loom-ui kind for shape "no_such_shape"'
      );
      expect(() => catalogFor(undefined)).not.toThrow();
    } finally {
      unregisterUserWidget("dave", "mystery");
    }
    // An inherited Object.prototype key is not a shape.
    registerUserWidget("dave", {
      type: "proto",
      canonicalShape: "constructor",
      shape: "",
      goodFor: "",
      defaultSize: { w: 3, h: 2 },
    });
    try {
      expect(kindForShape("constructor")).toBeUndefined();
      expect(() => catalogFor("dave")).toThrow('has no loom-ui kind for shape "constructor"');
    } finally {
      unregisterUserWidget("dave", "proto");
    }
  });
});
