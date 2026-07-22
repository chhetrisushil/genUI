import { defineCatalog } from "@loom/plugin-a2ui";
import { describe, expect, it } from "vitest";
import {
  GENUI_CATALOG_ID,
  a2uiCatalog,
  a2uiSchemaFor,
  isKnownWidget,
  knownWidgetTypes,
  registerWidget,
  unregisterWidget,
  widgetEntry,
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
