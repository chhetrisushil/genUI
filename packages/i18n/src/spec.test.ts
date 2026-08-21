import { describe, expect, it } from "vitest";
import { messageParameters } from "./format.js";
import {
  type LocaleResource,
  classifyChange,
  diffSpecs,
  entryTypeOf,
  localizationEntry,
  localizationSpec,
  resourceStatus,
  sourceHash,
} from "./spec.js";

describe("sourceHash", () => {
  it("is stable and differs on any change", () => {
    expect(sourceHash("Revenue")).toBe(sourceHash("Revenue"));
    expect(sourceHash("Revenue")).not.toBe(sourceHash("revenue"));
    expect(sourceHash("Revenue")).not.toBe(sourceHash("Net Revenue"));
  });

  it("is 16 hex characters — 64 bits", () => {
    // 32 bits would collide about 1% of the time across a 10k catalogue, which
    // would silently mark a stale translation current.
    expect(sourceHash("anything")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("hashes text, not code units — same answer for the same characters", () => {
    expect(sourceHash("Umsatz für Q3 — €1,2 Mio. 🎉")).toMatch(/^[0-9a-f]{16}$/);
    expect(sourceHash("café")).not.toBe(sourceHash("cafe"));
  });

  it("does not collide across a realistic catalogue", () => {
    const hashes = new Set<string>();
    for (let i = 0; i < 20_000; i++) hashes.add(sourceHash(`Message number ${i}`));
    expect(hashes.size).toBe(20_000);
  });
});

describe("reading a message's shape", () => {
  it("recognises plural, select, rich text and plain", () => {
    expect(entryTypeOf("Revenue")).toBe("text");
    expect(entryTypeOf("{count, plural, one {# order} other {# orders}}")).toBe("plural");
    expect(entryTypeOf("{kind, select, a {A} other {B}}")).toBe("select");
    expect(entryTypeOf("Read the <b>docs</b>")).toBe("richText");
  });

  it("extracts the placeholders a translator must preserve", () => {
    // A parameter dropped in translation leaves a hole in the sentence; one
    // invented renders literally. Derived from the message so the two can't drift.
    expect(messageParameters("Hello {name}, you have {count, number} items")).toEqual([
      { name: "name", type: "string" },
      { name: "count", type: "number" },
    ]);
  });

  it("finds parameters nested inside plural arms", () => {
    const params = messageParameters("{n, plural, other {# of {total} on {day, date}}}");
    expect(params.map((p) => p.name)).toEqual(["n", "total", "day"]);
  });

  it("returns nothing rather than throwing on broken ICU", () => {
    expect(messageParameters("{count, plural, other {# orders")).toEqual([]);
  });
});

describe("building entries", () => {
  it("carries the context a catalogue cannot", () => {
    const entry = localizationEntry({
      key: "dashboard.revenue",
      sourceMessage: "Revenue",
      context: "KPI card title",
      description: "Total revenue for the selected reporting period.",
      constraints: { maxLines: 1 },
    });
    expect(entry).toMatchObject({
      key: "dashboard.revenue",
      type: "text",
      context: "KPI card title",
      constraints: { maxLines: 1 },
    });
    expect(entry.sourceHash).toBe(sourceHash("Revenue"));
  });

  it("attaches parameters only where there are any", () => {
    const plain = localizationEntry({ key: "k", sourceMessage: "Revenue", context: "c" });
    expect(plain.parameters).toBeUndefined();
    const counted = localizationEntry({
      key: "k",
      sourceMessage: "{count, plural, other {# orders}}",
      context: "c",
    });
    expect(counted.parameters).toEqual([{ name: "count", type: "plural" }]);
  });

  it("lists a key once, however many source strings collapse onto it", () => {
    // Keys collapse casing variants on purpose — "Revenue by region" and
    // "Revenue by Region" are ONE translation task. Listing the key twice asks
    // for that task twice under a name that can hold one answer, and made a
    // fully translated locale report strings as stale.
    const spec = localizationSpec("dash", [
      localizationEntry({ key: "widget.revenue", sourceMessage: "Revenue", context: "c" }),
      localizationEntry({ key: "widget.revenue", sourceMessage: "REVENUE", context: "c" }),
    ]);
    expect(spec.entries).toHaveLength(1);
    expect(spec.entries[0].sourceMessage).toBe("Revenue");
  });

  it("sorts entries so a regenerated spec diffs cleanly", () => {
    const spec = localizationSpec("dash", [
      localizationEntry({ key: "z", sourceMessage: "Z", context: "c" }),
      localizationEntry({ key: "a", sourceMessage: "A", context: "c" }),
    ]);
    expect(spec.entries.map((e) => e.key)).toEqual(["a", "z"]);
  });
});

describe("§35 change classification", () => {
  it("treats a re-cased or re-punctuated message as non-semantic", () => {
    // Sending these to a translation team as new work trains them to skim.
    expect(classifyChange("Revenue Dashboard", "Revenue dashboard")).toBe("non-semantic");
    expect(classifyChange("Revenue", "Revenue:")).toBe("non-semantic");
    expect(classifyChange("Top  products", "Top products")).toBe("non-semantic");
  });

  it("treats changed words as semantic, because every translation is now wrong", () => {
    expect(classifyChange("Revenue", "Net Revenue")).toBe("semantic");
    expect(classifyChange("Customer", "Account")).toBe("semantic");
  });

  it("recognises no change at all", () => {
    expect(classifyChange("Revenue", "Revenue")).toBe("unchanged");
  });
});

describe("diffing two specifications", () => {
  const spec = (entries: [string, string][]) =>
    localizationSpec(
      "dash",
      entries.map(([key, sourceMessage]) => localizationEntry({ key, sourceMessage, context: "c" }))
    );

  it("reports what appeared, what went, and what changed how", () => {
    const before = spec([
      ["a", "Revenue"],
      ["b", "Orders"],
      ["gone", "Removed"],
    ]);
    const after = spec([
      ["a", "Net Revenue"],
      ["b", "Orders:"],
      ["new", "Added"],
    ]);
    const diff = diffSpecs(before, after);
    expect(diff.added.map((e) => e.key)).toEqual(["new"]);
    expect(diff.removed.map((e) => e.key)).toEqual(["gone"]);
    expect(diff.changed).toEqual([
      { key: "a", before: "Revenue", after: "Net Revenue", change: "semantic" },
      { key: "b", before: "Orders", after: "Orders:", change: "non-semantic" },
    ]);
  });

  it("says nothing changed when nothing did", () => {
    const one = spec([["a", "Revenue"]]);
    const diff = diffSpecs(one, spec([["a", "Revenue"]]));
    expect(diff).toEqual({ added: [], removed: [], changed: [] });
  });
});

describe("what a locale resource still owes", () => {
  const spec = localizationSpec("dash", [
    localizationEntry({ key: "a", sourceMessage: "Revenue", context: "c" }),
    localizationEntry({ key: "b", sourceMessage: "Orders", context: "c" }),
    localizationEntry({ key: "c", sourceMessage: "Export", context: "c" }),
  ]);

  const resource = (messages: LocaleResource["messages"]): LocaleResource => ({
    namespace: "dash",
    locale: "de",
    version: "1",
    messages,
  });

  it("answers staleness per key, which a spec version cannot", () => {
    // The whole reason for sourceHash: one copy edit invalidates ONE key, not
    // the locale, and not nothing.
    const status = resourceStatus(
      spec,
      resource({
        a: { message: "Umsatz", sourceHash: sourceHash("Revenue") },
        b: { message: "Bestellungen", sourceHash: sourceHash("Orders (old wording)") },
      })
    );
    expect(status.current).toEqual(["a"]);
    expect(status.stale).toEqual(["b"]);
    expect(status.missing).toEqual(["c"]);
  });

  it("treats a blank translation as untranslated", () => {
    const status = resourceStatus(spec, resource({ a: { message: "", sourceHash: "x" } }));
    expect(status.missing).toContain("a");
  });

  it("flags a plain-string translation as unverifiable rather than current", () => {
    // A resource with no recorded hash might be current or might be years stale;
    // claiming it is current is the failure that ships a wrong translation.
    const status = resourceStatus(spec, resource({ a: "Umsatz" }));
    expect(status.unverifiable).toEqual(["a"]);
    expect(status.current).toEqual([]);
  });

  it("names translations the product no longer has a string for", () => {
    const status = resourceStatus(spec, resource({ retired: "Alt" }));
    expect(status.orphaned).toEqual(["retired"]);
  });
});
