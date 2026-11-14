import { sourceHash } from "@genui/i18n";
import type { ExperienceNode } from "@loomwork/ui-core";
import { describe, expect, it } from "vitest";
import { bare, cont, sem } from "./experience.test-support.js";
import { specFromExperience, specFromMany } from "./localization-spec.js";

/** A page titled "Sales overview" holding a titled metric and a note with prose. */
const page = (...parts: ExperienceNode[]): ExperienceNode =>
  cont("root", "U", parts, { title: bare("Sales overview") });
const metric = (title: string, id = "c1"): ExperienceNode => sem(id, "G", { label: bare(title) });
const note = sem("c2", "H", {
  label: bare("Weekly takeaway"),
  props: { text: "Revenue held steady across every region." },
});
const layout = page(metric("Gross revenue"), note);

describe("a spec derived from a dashboard", () => {
  const spec = specFromExperience("genui", layout);
  const byMessage = (m: string) => spec.entries.find((e) => e.sourceMessage === m);

  it("covers every user-visible string in the layout", () => {
    expect(spec.entries.map((e) => e.sourceMessage).sort()).toEqual([
      "Gross revenue",
      "Revenue held steady across every region.",
      "Sales overview",
      "Weekly takeaway",
    ]);
  });

  it("tells a translator where each string appears", () => {
    // The thing a bare catalogue cannot say, and the reason §13 exists.
    expect(byMessage("Sales overview")?.uiLocation).toBe("Blueprint > Sales overview > title");
    expect(byMessage("Gross revenue")?.uiLocation).toBe("Blueprint > Gross revenue > title");
    expect(byMessage("Revenue held steady across every region.")?.uiLocation).toContain("text");
  });

  it("says what KIND of string it is, not just where — the path twice helps nobody", () => {
    // A container title is a title slot like any other in the Experience model (there is no page-title slot).
    expect(byMessage("Sales overview")?.context).toMatch(/title/);
    expect(byMessage("Gross revenue")?.context).toMatch(/Widget title/);
    expect(byMessage("Revenue held steady across every region.")?.context).toMatch(/prose/);
  });

  it("warns that a title has one line and prose does not", () => {
    expect(byMessage("Sales overview")?.constraints).toEqual({ maxLines: 1 });
    expect(byMessage("Revenue held steady across every region.")?.constraints).toBeUndefined();
  });

  it("records the source hash each translation will be measured against", () => {
    expect(byMessage("Gross revenue")?.sourceHash).toBe(sourceHash("Gross revenue"));
  });

  it("mints a readable, scoped key rather than using the English as one", () => {
    expect(byMessage("Sales overview")?.key).toBe("widget.sales_overview");
    expect(byMessage("Gross revenue")?.key).toBe("widget.gross_revenue");
  });

  it("gives casing variants ONE key, so the work is commissioned once", () => {
    // Five such pairs existed in the real dashboard estate.
    const variant = page(metric("Gross Revenue"));
    const entry = specFromExperience("genui", variant).entries.find(
      (e) => e.sourceMessage === "Gross Revenue"
    );
    expect(entry?.key).toBe("widget.gross_revenue");
  });

  it("keeps keys stable when a message is reworded, given what came before", () => {
    // Minting alone cannot do this — it is a function of the words. The registry
    // is what turns a rewording into STALE translations rather than orphaned ones.
    const reworded = page(metric("Net revenue"));
    const spec = specFromExperience("genui", reworded, {
      knownKeys: [{ key: "widget.gross_revenue", sourceMessage: "Net revenue", scope: "widget" }],
    });
    expect(spec.entries.find((e) => e.sourceMessage === "Net revenue")?.key).toBe(
      "widget.gross_revenue"
    );
  });

  it("is byte-identical when regenerated, so its diff shows only real change", () => {
    expect(JSON.stringify(specFromExperience("genui", layout))).toBe(JSON.stringify(spec));
  });
});

describe("a spec covering several dashboards", () => {
  const other = page(metric("Orders", "x"));

  it("asks for a shared phrase once, not once per dashboard", () => {
    // Sending the same string twice is how a glossary drifts: two translators,
    // two answers, and no way to tell which is right.
    const spec = specFromMany("genui", [{ experience: layout }, { experience: other }]);
    const overview = spec.entries.filter((e) => e.sourceMessage === "Sales overview");
    expect(overview).toHaveLength(1);
    expect(spec.entries.some((e) => e.sourceMessage === "Orders")).toBe(true);
  });
});

describe("messages with placeholders", () => {
  it("tells a translator what must be preserved", () => {
    const withParams = cont("root", "U", [], {
      title: bare("{count, plural, =0 {No orders} one {One order} other {# orders}}"),
    });
    const entry = specFromExperience("genui", withParams).entries[0];
    expect(entry.type).toBe("plural");
    expect(entry.parameters).toEqual([{ name: "count", type: "plural" }]);
  });
});
