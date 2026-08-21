import { describe, expect, it } from "vitest";
import { KeyRegistry, mintKey, normalizeKeySource, scopeFor } from "./keys.js";

describe("normalization decides what counts as the same string", () => {
  it("ignores case and punctuation", () => {
    expect(normalizeKeySource("Revenue by Region")).toBe(normalizeKeySource("Revenue by region"));
    expect(normalizeKeySource("Top products!")).toBe(normalizeKeySource("Top products"));
    expect(normalizeKeySource("  Top   products  ")).toBe("top products");
  });

  it("folds accents, so one word is one key", () => {
    expect(normalizeKeySource("café")).toBe(normalizeKeySource("cafe"));
  });

  it("keeps genuinely different words apart", () => {
    expect(normalizeKeySource("Revenue")).not.toBe(normalizeKeySource("Net revenue"));
  });
});

describe("minting", () => {
  it("is deterministic — the same words always give the same key", () => {
    // The property the PRD asks a MODEL to provide and cannot: regenerate a
    // dashboard and the key is unchanged, so its translations survive.
    expect(mintKey("Gross revenue", "widget")).toBe(mintKey("Gross revenue", "widget"));
  });

  it("collapses the casing variants a model actually produces", () => {
    // Five such pairs existed in the real dashboard estate, each one a
    // translation commissioned twice.
    expect(mintKey("Revenue by Region", "widget")).toBe(mintKey("Revenue by region", "widget"));
    expect(mintKey("Total Orders", "widget")).toBe(mintKey("Total orders", "widget"));
  });

  it("produces something a human can read in a diff", () => {
    expect(mintKey("Gross revenue", "widget")).toBe("widget.gross_revenue");
    expect(mintKey("Sales overview", "dashboard")).toBe("dashboard.sales_overview");
  });

  it("separates the same word doing different jobs", () => {
    // A filter labelled "Region" and a column named "Region" may need different
    // lengths, and a translator should be able to tell them apart.
    expect(mintKey("Region", "filter")).not.toBe(mintKey("Region", "data"));
  });

  it("keeps long messages readable and still distinct", () => {
    const a = `Revenue held steady across every region this quarter ${"x".repeat(80)}`;
    const b = `Revenue held steady across every region this quarter ${"y".repeat(80)}`;
    expect(mintKey(a, "note").length).toBeLessThan(90);
    expect(mintKey(a, "note")).not.toBe(mintKey(b, "note"));
  });

  it("does not produce an empty key", () => {
    expect(mintKey("", "widget")).toBe("widget.untitled");
    expect(mintKey("!!!", "widget")).toBe("widget.untitled");
  });
});

describe("scope inferred from location", () => {
  it("reads the role out of the ui path", () => {
    expect(scopeFor("Dashboard > title")).toBe("dashboard");
    expect(scopeFor("Dashboard > Revenue > title")).toBe("widget");
    expect(scopeFor("Dashboard > Revenue > text")).toBe("note");
    expect(scopeFor("Dashboard filters > region label")).toBe("filter");
    expect(scopeFor("View v1 > title")).toBe("view");
    expect(scopeFor(undefined)).toBe("data");
  });
});

describe("the registry keeps established keys", () => {
  it("reuses a key for the same words", () => {
    const registry = new KeyRegistry([
      { key: "kpi.revenue", sourceMessage: "Revenue", scope: "widget" },
    ]);
    // A nicer key someone assigned by hand wins over what minting would produce.
    expect(registry.resolve("Revenue", "widget")).toBe("kpi.revenue");
    expect(registry.resolve("revenue", "widget")).toBe("kpi.revenue");
  });

  it("mints for words it has not seen", () => {
    const registry = new KeyRegistry();
    expect(registry.resolve("Gross revenue", "widget")).toBe("widget.gross_revenue");
    expect(registry.size).toBe(1);
  });

  it("is stable across repeated generations", () => {
    const registry = new KeyRegistry();
    const first = registry.resolve("Revenue by Region", "widget");
    // A second pass over a regenerated dashboard, worded slightly differently.
    expect(registry.resolve("Revenue by region", "widget")).toBe(first);
    expect(registry.size).toBe(1);
  });

  it("keeps the key when a message is reworded, so translations go stale not missing", () => {
    // §35: a semantic edit is new work for the SAME key. The difference between
    // stale and orphaned is whether a translation team can see what happened.
    const registry = new KeyRegistry([
      { key: "widget.revenue", sourceMessage: "Revenue", scope: "widget" },
    ]);
    expect(registry.rename("widget.revenue", "Net revenue")).toBe(true);
    expect(registry.resolve("Net revenue", "widget")).toBe("widget.revenue");
    // And the old wording no longer claims that key, so bringing the original
    // text back is a NEW string rather than a silent re-use of a translation
    // that now belongs to different words.
    const revived = registry.resolve("Revenue", "widget");
    expect(revived).not.toBe("widget.revenue");
    expect(revived).toMatch(/^widget\.revenue_[0-9a-f]{6}$/);
  });

  it("refuses to rename a key it does not have", () => {
    expect(new KeyRegistry().rename("nope", "x")).toBe(false);
  });

  it("does not let one message inherit another's translation on a slug clash", () => {
    const registry = new KeyRegistry();
    const long = "Revenue held steady across every region and channel this quarter";
    const a = registry.resolve(`${long} — part one`, "note");
    const b = registry.resolve(`${long} — part two`, "note");
    expect(a).not.toBe(b);
  });

  it("hands back its records so they can be persisted", () => {
    const registry = new KeyRegistry();
    registry.resolve("Revenue", "widget");
    expect(registry.records()).toEqual([
      { key: "widget.revenue", sourceMessage: "Revenue", scope: "widget" },
    ]);
  });
});
