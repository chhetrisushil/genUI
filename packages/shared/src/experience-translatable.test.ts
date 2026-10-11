import type { ContainerNode, ExperienceNode } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import {
  applyExperienceText,
  collectExperienceText,
  walkExperienceText,
} from "./experience-translatable.js";
import { bare, cont, sem, text } from "./experience.test-support.js";
import { mergeTranslatable } from "./translatable.js";

// translatable.test.ts's layout cases over an Experience tree.

const tree = (): ContainerNode =>
  cont(
    "root",
    "U",
    [
      sem("c1", "A", {
        label: bare("Gross revenue"),
        props: { hiddenColumns: ["Revenue"] },
        handle: "OPQ_1",
      }),
      sem("c2", "B", {
        type: "Note",
        label: bare("Callout"),
        props: { text: "EMEA is down 12% week over week." },
      }),
      sem("c3", "C", {
        type: "Form",
        label: bare("Request a report"),
        props: {
          form: {
            fields: [
              {
                name: "region",
                kind: "select",
                label: "Region",
                placeholder: "Pick a region",
                options: ["EMEA", "APAC"],
              },
            ],
            submitLabel: "Build it",
          },
          submit: { label: "Generate", promptTemplate: "Report for {{region}}" },
        },
      }),
    ],
    { title: bare("Regional sales") }
  );

const texts = (n: ExperienceNode): string[] => collectExperienceText(n).map((t) => t.text);

describe("collectExperienceText", () => {
  it("collects the composer's own writing", () => {
    const all = texts(tree());
    for (const t of [
      "Regional sales",
      "Gross revenue",
      "Callout",
      "EMEA is down 12% week over week.",
      "Request a report",
      "Region",
      "Pick a region",
      "Build it",
      "Generate",
    ])
      expect(all).toContain(t);
  });

  it("deduplicates, so a repeated label is translated once", () => {
    const t = cont("root", "U", [
      sem("a", "A", { label: bare("Revenue") }),
      sem("b", "B", { label: bare("Revenue") }),
    ]);
    expect(texts(t)).toEqual(["Revenue"]);
  });

  it("never collects values the viewer submits back", () => {
    const all = texts(tree());
    expect(all).not.toContain("EMEA");
    expect(all).not.toContain("APAC");
    expect(all).not.toContain("Report for {{region}}");
    expect(all).not.toContain("region");
  });

  it("marks hiddenColumns as data, so it gets fenced before a model sees it", () => {
    const rev = collectExperienceText(tree()).find((t) => t.text === "Revenue");
    expect(rev?.origin).toBe("data");
  });

  it("carries a keyed message's key, and none for a bare string", () => {
    const t = cont("root", "U", [
      sem("a", "A", { label: text("widget.revenue", "Revenue") }),
      sem("b", "B", { label: bare("Orders") }),
    ]);
    const items = collectExperienceText(t);
    expect(items.find((i) => i.text === "Revenue")?.key).toBe("widget.revenue");
    expect(items.find((i) => i.text === "Orders")?.key).toBeUndefined();
  });

  it("names where each string appears, like the blueprint walk did", () => {
    const items = collectExperienceText(tree());
    expect(items.find((i) => i.text === "Gross revenue")?.where).toBe(
      "Blueprint > Gross revenue > title"
    );
    expect(items.find((i) => i.text === "Regional sales")?.where).toBe(
      "Blueprint > Regional sales > title"
    );
    expect(items.find((i) => i.text === "Callout")?.where).toBe("Blueprint > Callout > title");
  });

  it("visits a text-prop that is a message, wherever it sits", () => {
    const t = cont("root", "U", [
      sem("a", "A", { props: { headline: text("k.h", "Big news"), threshold: 5 } }),
    ]);
    expect(collectExperienceText(t)).toMatchObject([{ text: "Big news", key: "k.h" }]);
  });

  it("skips a blank label", () => {
    expect(texts(cont("root", "U", [sem("a", "A", { label: bare("  ") })]))).toEqual([]);
  });

  it("names an unlabelled node by its type", () => {
    const t = cont("root", "U", [sem("a", "A", { type: "Note", props: { text: "Hello" } })]);
    expect(collectExperienceText(t)[0]?.where).toBe("Blueprint > Note > text");
  });
});

describe("applyExperienceText", () => {
  const map = {
    "Regional sales": "Regionale Umsätze",
    "Gross revenue": "Bruttoumsatz",
    Callout: "Hinweis",
    Region: "Region (de)",
    "Build it": "Erstellen",
    Revenue: "Umsatz",
  };

  it("substitutes every slot it collected", () => {
    const out = applyExperienceText(tree(), map);
    expect(texts(out)).toContain("Bruttoumsatz");
    expect(texts(out)).toContain("Regionale Umsätze");
    expect(texts(out)).toContain("Erstellen");
  });

  it("keeps a bare message's key, so the next extraction recognises it", () => {
    const out = applyExperienceText(
      cont("root", "U", [sem("a", "A", { label: bare("Revenue") })]),
      map
    );
    const label = (out as { children: { label: unknown }[] }).children[0]?.label;
    expect(label).toEqual({ key: "Revenue", fallback: "Umsatz" });
  });

  it("looks a keyed message up by its key FIRST, then by its text", () => {
    const t = cont("root", "U", [sem("a", "A", { label: text("widget.revenue", "Revenue") })]);
    const out = applyExperienceText(t, {
      "widget.revenue": "Umsatz (key)",
      Revenue: "Umsatz (text)",
    });
    expect((out as { children: { label: { fallback: string } }[] }).children[0]?.label).toEqual({
      key: "widget.revenue",
      fallback: "Umsatz (key)",
    });
  });

  it("passes untranslated text through rather than blanking it", () => {
    const out = applyExperienceText(tree(), { "Gross revenue": "" });
    expect(texts(out)).toContain("Gross revenue");
  });

  it("returns the same label object when nothing changed", () => {
    const t = tree();
    const out = applyExperienceText(t, {}) as typeof t & { children: { label: unknown }[] };
    expect(out.children[0]?.label).toBe((t as typeof out).children[0]?.label);
  });

  it("leaves submitted values alone", () => {
    const out = applyExperienceText(tree(), { EMEA: "X", APAC: "Y", region: "Z" });
    const form = (
      out as unknown as {
        children: { props: { form: { fields: { options: string[]; name: string }[] } } }[];
      }
    ).children[2]?.props.form.fields[0];
    expect(form?.options).toEqual(["EMEA", "APAC"]);
    expect(form?.name).toBe("region");
  });

  it("does not mutate the input", () => {
    const t = tree();
    const before = JSON.stringify(t);
    applyExperienceText(t, map);
    expect(JSON.stringify(t)).toBe(before);
  });

  it("rewrites hiddenColumns with the same map as the data", () => {
    const out = applyExperienceText(tree(), map);
    const props = (out as unknown as { children: { props: { hiddenColumns: string[] } }[] })
      .children[0]?.props;
    expect(props?.hiddenColumns).toEqual(["Umsatz"]);
  });

  it("translates a container's title and keeps its structure", () => {
    const out = applyExperienceText(tree(), map) as {
      title: unknown;
      children: unknown[];
      id: string;
    };
    expect(out.title).toEqual({ key: "Regional sales", fallback: "Regionale Umsätze" });
    expect(out.children).toHaveLength(3);
    expect(out.id).toBe("root");
  });

  it("walking with the identity visitor is a deep no-op", () => {
    const t = tree();
    expect(walkExperienceText(t, (s) => s)).toEqual(t);
  });
});

describe("mergeTranslatable over Experience collections", () => {
  it("deduplicates across trees, keeping first-encounter order", () => {
    const a = collectExperienceText(cont("r", "U", [sem("a", "A", { label: bare("Revenue") })]));
    const b = collectExperienceText(
      cont("r", "U", [
        sem("a", "A", { label: bare("Revenue") }),
        sem("b", "B", { label: bare("Orders") }),
      ])
    );
    expect(mergeTranslatable(a, b).map((t) => t.text)).toEqual(["Revenue", "Orders"]);
  });
});
