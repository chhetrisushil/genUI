import { sourceHash } from "@genui/i18n";
import {
  type ContainerNode,
  type Experience,
  type ExperienceNode,
  genesis,
  mergeExperiences,
} from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import { describe, expect, it } from "vitest";
import {
  describeExperienceLocalizationConflict,
  experienceLocalizationConflicts,
} from "./experience-localization-merge.js";
import { bare, cont, sem, text, titled } from "./experience.test-support.js";
import { specFromExperience, specFromMany } from "./localization-spec.js";
import { experienceLocalizationStatus } from "./localization-status.js";
import { coverageOf } from "./localization-status.js";
import { evaluateRelease } from "./release-policy.js";

// localization-status / localization-spec / localization-merge (and the release-policy consumer)
// over an Experience.

describe("classifying an experience against a catalogue", () => {
  const rows = (cat: Record<string, string>, ...t: string[]) =>
    experienceLocalizationStatus(titled(...t), cat);

  it("says which strings a reader will see translated", () => {
    const r = rows({ "widget.revenue": "Umsatz" }, "Revenue", "Orders");
    expect(r.find((x) => x.source === "Revenue")).toMatchObject({
      state: "translated",
      rendered: "Umsatz",
    });
    expect(r.find((x) => x.source === "Orders")).toMatchObject({
      state: "fallback",
      rendered: "Orders",
    });
  });

  it("resolves by key first, then by the English text", () => {
    expect(rows({ Revenue: "Umsatz (text)" }, "Revenue")[0]?.rendered).toBe("Umsatz (text)");
    expect(
      rows({ "widget.revenue": "Umsatz (key)", Revenue: "Umsatz (text)" }, "Revenue")[0]?.rendered
    ).toBe("Umsatz (key)");
  });

  it("uses a keyed message's own key", () => {
    const r = experienceLocalizationStatus(titled(text("dash.rev", "Revenue")), {
      "dash.rev": "Umsatz",
    });
    expect(r[0]).toMatchObject({ key: "dash.rev", state: "translated" });
  });

  it("treats a blank entry as untranslated, not as a translation to nothing", () => {
    expect(rows({ "widget.revenue": "" }, "Revenue")[0]).toMatchObject({
      state: "fallback",
      rendered: "Revenue",
    });
  });

  it("names where each string appears, for someone who has to find it", () => {
    expect(rows({}, "Revenue")[0]?.where).toContain("title");
  });

  it("flags a translation much longer than its source, and nothing else", () => {
    expect(
      rows({ "widget.revenue": "Gesamtumsatzentwicklung im Zeitraum" }, "Revenue")[0]?.expansion
    ).toBeGreaterThan(1.4);
    expect(rows({ "widget.revenue": "Umsatz" }, "Revenue")[0]?.expansion).toBeUndefined();
    expect(rows({}, "Revenue")[0]?.expansion).toBeUndefined();
  });

  it("counts coverage, and calls an experience with no text fully covered", () => {
    expect(
      coverageOf(rows({ "widget.revenue": "Umsatz" }, "Revenue", "Orders", "Customers"))
    ).toEqual({ translated: 1, total: 3, percent: 33 });
    expect(coverageOf(experienceLocalizationStatus(cont("r", "U", []), {}))).toEqual({
      translated: 0,
      total: 0,
      percent: 100,
    });
  });

  it("feeds the release policy exactly as the blueprint rows did", () => {
    const tr = experienceLocalizationStatus(titled("Revenue"), { "widget.revenue": "Umsatz" });
    const ok = evaluateRelease(new Map([["de-DE", tr]]), { requiredLocales: ["de-DE"] });
    expect(ok.allowed).toBe(true);
    const behind = evaluateRelease(
      new Map([["de-DE", experienceLocalizationStatus(titled("Revenue"), {})]]),
      { requiredLocales: ["de-DE"] }
    );
    expect(behind.allowed).toBe(false);
    expect(behind.blockers[0]).toMatch(/de-DE is required and 0% translated/);
  });
});

describe("a spec derived from an experience", () => {
  const root = cont(
    "root",
    "U",
    [
      sem("c1", "A", { label: bare("Gross revenue") }),
      sem("c2", "B", {
        type: "Note",
        label: bare("Weekly takeaway"),
        props: { text: "Revenue held steady across every region." },
      }),
    ],
    { title: bare("Sales overview") }
  );
  const spec = specFromExperience("genui", root);
  const by = (m: string) => spec.entries.find((e) => e.sourceMessage === m);

  it("covers every user-visible string in the tree", () => {
    expect(spec.entries.map((e) => e.sourceMessage).sort()).toEqual([
      "Gross revenue",
      "Revenue held steady across every region.",
      "Sales overview",
      "Weekly takeaway",
    ]);
  });

  it("tells a translator where each string appears, and what kind it is", () => {
    expect(by("Gross revenue")?.uiLocation).toBe("Blueprint > Gross revenue > title");
    expect(by("Gross revenue")?.context).toMatch(/Widget title/);
    expect(by("Revenue held steady across every region.")?.context).toMatch(/prose/);
    expect(by("Sales overview")?.context).toMatch(/Widget title/);
  });

  it("warns that a title has one line and prose does not", () => {
    expect(by("Gross revenue")?.constraints).toEqual({ maxLines: 1 });
    expect(by("Revenue held steady across every region.")?.constraints).toBeUndefined();
  });

  it("records the source hash and mints a scoped key for a bare string", () => {
    expect(by("Gross revenue")?.sourceHash).toBe(sourceHash("Gross revenue"));
    expect(by("Gross revenue")?.key).toBe("widget.gross_revenue");
  });

  it("keeps a key the artifact already carries", () => {
    const keyed = cont("root", "U", [sem("a", "A", { label: text("dash.rev", "Revenue") })]);
    expect(specFromExperience("genui", keyed).entries[0]?.key).toBe("dash.rev");
  });

  it("keeps keys stable when a message is reworded, given what came before", () => {
    const reworded = cont("root", "U", [sem("a", "A", { label: bare("Net revenue") })]);
    const s = specFromExperience("genui", reworded, {
      knownKeys: [{ key: "widget.gross_revenue", sourceMessage: "Net revenue", scope: "widget" }],
    });
    expect(s.entries[0]?.key).toBe("widget.gross_revenue");
  });

  it("is byte-identical when regenerated", () => {
    expect(JSON.stringify(specFromExperience("genui", root))).toBe(JSON.stringify(spec));
  });

  it("asks for a shared phrase once across experiences", () => {
    const other = cont("r2", "U", [sem("x", "A", { label: bare("Orders") })], {
      title: bare("Sales overview"),
    });
    const many = specFromMany("genui", [{ experience: root }, { experience: other }]);
    expect(many.entries.filter((e) => e.sourceMessage === "Sales overview")).toHaveLength(1);
    expect(many.entries.some((e) => e.sourceMessage === "Orders")).toBe(true);
  });

  it("tells a translator what must be preserved in a placeholder message", () => {
    const e = specFromExperience(
      "genui",
      cont("r", "U", [], {
        title: bare("{count, plural, =0 {No orders} one {One order} other {# orders}}"),
      })
    ).entries[0];
    expect(e?.type).toBe("plural");
    expect(e?.parameters).toEqual([{ name: "count", type: "plural" }]);
  });
});

describe("one key meaning two things", () => {
  const tree = (...w: [string, ReturnType<typeof text>][]): ExperienceNode =>
    cont(
      "root",
      "U",
      w.map(([id, label], i) => sem(id, String.fromCharCode(66 + i), { label }))
    );

  it("is a conflict, and says which branch said what", () => {
    const ours = tree(["a", text("entity.customer", "Customer")]);
    const theirs = tree(["b", text("entity.customer", "Account")]);
    const merged = tree(
      ["a", text("entity.customer", "Customer")],
      ["b", text("entity.customer", "Account")]
    );
    const c = experienceLocalizationConflicts(ours, theirs, merged);
    expect(c).toHaveLength(1);
    expect(c[0]?.key).toBe("entity.customer");
    expect(c[0]?.sides).toEqual(
      expect.arrayContaining([
        { nodeId: "a", message: "Customer", from: "ours" },
        { nodeId: "b", message: "Account", from: "theirs" },
      ])
    );
  });

  it("is not raised when both sides agree on the words", () => {
    const m = tree(
      ["a", text("entity.customer", "Customer")],
      ["b", text("entity.customer", "Customer")]
    );
    expect(
      experienceLocalizationConflicts(
        tree(["a", text("entity.customer", "Customer")]),
        tree(["b", text("entity.customer", "Customer")]),
        m
      )
    ).toEqual([]);
  });

  it("is not raised for different keys, however different the text", () => {
    const m = tree(
      ["a", text("dashboard.forecast", "Forecast")],
      ["b", text("dashboard.margin", "Margin")]
    );
    expect(
      experienceLocalizationConflicts(
        tree(["a", text("dashboard.forecast", "Forecast")]),
        tree(["b", text("dashboard.margin", "Margin")]),
        m
      )
    ).toEqual([]);
  });

  it("ignores bare strings, whose key is their own text", () => {
    const m = tree(["a", bare("Customer")], ["b", bare("Account")]);
    expect(
      experienceLocalizationConflicts(
        tree(["a", bare("Customer")]),
        tree(["b", bare("Account")]),
        m
      )
    ).toEqual([]);
  });

  it("does not blame a branch for a use both sides already had", () => {
    const shared: [string, ReturnType<typeof text>] = [
      "shared",
      text("entity.customer", "Customer"),
    ];
    const c = experienceLocalizationConflicts(
      tree(shared),
      tree(shared, ["b", text("entity.customer", "Account")]),
      tree(shared, ["b", text("entity.customer", "Account")])
    );
    expect(c[0]?.sides.map((s) => s.nodeId)).toEqual(["b"]);
  });

  it("describes a conflict in the sentence the merge report uses", () => {
    const c = {
      key: "k",
      sides: [
        { nodeId: "a", message: "X", from: "ours" as const },
        { nodeId: "b", message: "Y", from: "theirs" as const },
      ],
    };
    expect(describeExperienceLocalizationConflict(c)).toBe(
      'key "k" means two different things: ours says "X" (a), theirs says "Y" (b)'
    );
  });
});

describe("wired into the merge, not merely written", () => {
  const sealed = (root: ContainerNode): Experience =>
    seal(
      genesis({
        experienceId: "exp-1",
        intent: { objective: "Merge fixture", source: "user" },
        root,
        meta: { author: "u", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
      })
    );
  const rootWith = (...w: [string, ReturnType<typeof text>][]) =>
    cont(
      "root",
      "U",
      w.map(([id, label], i) => sem(id, String.fromCharCode(66 + i), { label }))
    );

  it("mergeExperiences reports the same conflict, in the same sentence", () => {
    const base = sealed(rootWith());
    const ours = sealed(rootWith(["a", text("entity.customer", "Customer")]));
    const theirs = sealed(rootWith(["b", text("entity.customer", "Account")]));
    const r = mergeExperiences(base, ours, theirs);
    const conflict = r.conflicts.find((c) => c.kind === "message/message");
    expect(conflict?.ref).toBe("entity.customer");
    const direct = experienceLocalizationConflicts(
      ours.root,
      theirs.root,
      r.experience?.root as ExperienceNode
    );
    expect(direct.length).toBe(1);
    expect(conflict?.detail).toBe(describeExperienceLocalizationConflict(direct[0] as never));
  });

  it("stays silent on a merge with no localization problem", () => {
    const base = sealed(rootWith());
    const ours = sealed(rootWith(["a", text("dashboard.forecast", "Forecast")]));
    const theirs = sealed(rootWith(["b", text("dashboard.margin", "Margin")]));
    const r = mergeExperiences(base, ours, theirs);
    expect(r.conflicts.filter((c) => c.kind === "message/message")).toEqual([]);
  });
});
