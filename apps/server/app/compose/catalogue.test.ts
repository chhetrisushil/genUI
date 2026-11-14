import { defineCatalog } from "@loomwork/plugin-a2ui";
import { describe, expect, it } from "vitest";
import {
  GENUI_CATALOG_ID,
  a2uiCatalog,
  a2uiCatalogFor,
  a2uiSchemaFor,
  catalogueDocFor,
  isKnownWidget,
  isKnownWidgetFor,
  knownWidgetTypes,
  registerUserWidget,
  registerWidget,
  shapeFor,
  unregisterUserWidget,
  unregisterWidget,
  userWidgets,
  widgetEntry,
  widgetEntryFor,
} from "./catalogue";

// ── A2UI catalog projection ──────────────────────────────────────────────────
// Phase 1: every catalogue entry is expressible as an A2UI catalog component, and
// the whole registry assembles into one A2UI catalog document. These are the
// contract the client renderer and the egress bridge read.

describe("a2uiCatalog", () => {
  it("publishes under the genUI catalog id", () => {
    expect(a2uiCatalog().id).toBe(GENUI_CATALOG_ID);
  });

  it("names every registered widget as an A2UI component", () => {
    const cat = a2uiCatalog();
    for (const type of knownWidgetTypes()) {
      expect(cat.components[type]).toBeDefined();
      // A2UI requires the component discriminant to match the type key.
      expect(cat.components[type].component.const).toBe(type);
    }
  });

  it("is a valid A2UI catalog (round-trips through defineCatalog)", () => {
    const cat = a2uiCatalog();
    expect(defineCatalog(cat)).toEqual(cat);
  });

  it("built-in data widgets bind a canonical `data` prop", () => {
    const ts = a2uiCatalog().components.timeseries_chart;
    expect(ts.properties?.data).toEqual({ $ref: "genui_types.json#/CanonicalDataShape" });
  });

  it("the static note widget declares text, not data", () => {
    const note = a2uiCatalog().components.note;
    expect(note.properties?.text).toBeDefined();
    expect(note.properties?.data).toBeUndefined();
  });
});

describe("a2uiSchemaFor", () => {
  it("returns the explicit schema when an entry declares one", () => {
    const entry = widgetEntry("metric_card");
    expect(entry?.a2ui).toBeDefined();
    expect(a2uiSchemaFor(entry!)).toBe(entry!.a2ui);
  });

  it("derives a minimal schema for a widget registered without one", () => {
    registerWidget({
      type: "test_gauge",
      canonicalShape: "metric",
      shape: "{}",
      goodFor: "test",
      defaultSize: { w: 2, h: 2 },
    });
    try {
      expect(isKnownWidget("test_gauge")).toBe(true);
      const schema = a2uiSchemaFor(widgetEntry("test_gauge")!);
      expect(schema.component.const).toBe("test_gauge");
      // A data widget's derived schema exposes a bound `data` prop.
      expect(schema.properties?.data).toBeDefined();
      // And it flows into the assembled catalog automatically.
      expect(a2uiCatalog().components.test_gauge).toEqual(schema);
    } finally {
      // Keep the shared registry clean for sibling assertions.
      unregisterWidget("test_gauge");
    }
    expect(isKnownWidget("test_gauge")).toBe(false);
    expect(a2uiCatalog().components.test_gauge).toBeUndefined();
  });

  it("derives a config-only schema for a static widget", () => {
    registerWidget({
      type: "test_banner",
      canonicalShape: "",
      static: true,
      shape: "no data",
      goodFor: "test",
      defaultSize: { w: 12, h: 1 },
    });
    try {
      const schema = a2uiSchemaFor(widgetEntry("test_banner")!);
      expect(schema.properties?.config).toBeDefined();
      expect(schema.properties?.data).toBeUndefined();
    } finally {
      unregisterWidget("test_banner");
    }
  });
});

// ── Per-owner (user-registered) components ────────────────────────────────────

describe("owner-scoped registry", () => {
  const OWNER_A = "user_a";
  const OWNER_B = "user_b";
  const entryA = {
    type: "fancy_gauge",
    canonicalShape: "metric",
    shape: "{}",
    goodFor: "a radial gauge",
    defaultSize: { w: 3, h: 3 },
  };

  it("resolves an owner's component only for that owner", () => {
    registerUserWidget(OWNER_A, entryA);
    try {
      // Owner A sees it; owner B and the anonymous (built-ins-only) view do not.
      expect(isKnownWidgetFor(OWNER_A, "fancy_gauge")).toBe(true);
      expect(isKnownWidgetFor(OWNER_B, "fancy_gauge")).toBe(false);
      expect(isKnownWidgetFor(undefined, "fancy_gauge")).toBe(false);
      expect(widgetEntryFor(OWNER_A, "fancy_gauge")).toBe(entryA);
      expect(shapeFor(OWNER_A, "fancy_gauge")).toBe("metric");
      expect(userWidgets(OWNER_A).map((w) => w.type)).toEqual(["fancy_gauge"]);
      expect(userWidgets(OWNER_B)).toEqual([]);
    } finally {
      unregisterUserWidget(OWNER_A, "fancy_gauge");
    }
    expect(isKnownWidgetFor(OWNER_A, "fancy_gauge")).toBe(false);
  });

  it("built-ins remain visible to every owner and win a name collision", () => {
    expect(isKnownWidgetFor(OWNER_A, "metric_card")).toBe(true);
    expect(isKnownWidgetFor(undefined, "metric_card")).toBe(true);
    // Built-in resolves ahead of an owner override of the same type name.
    registerUserWidget(OWNER_A, { ...entryA, type: "metric_card", canonicalShape: "bars" });
    try {
      expect(widgetEntryFor(OWNER_A, "metric_card")?.canonicalShape).toBe("metric");
    } finally {
      unregisterUserWidget(OWNER_A, "metric_card");
    }
  });

  it("surfaces an owner's component in that owner's composer doc + A2UI catalog", () => {
    registerUserWidget(OWNER_A, entryA);
    try {
      expect(catalogueDocFor(OWNER_A)).toContain("fancy_gauge");
      expect(catalogueDocFor(OWNER_B)).not.toContain("fancy_gauge");
      expect(a2uiCatalogFor(OWNER_A).components.fancy_gauge).toBeDefined();
      expect(a2uiCatalogFor(OWNER_B).components.fancy_gauge).toBeUndefined();
    } finally {
      unregisterUserWidget(OWNER_A, "fancy_gauge");
    }
  });
});
