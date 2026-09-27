import type { CanonicalDataShape, PublicLayoutSchema } from "@genui/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the catalogue is mocked, because the catalogue is now the only input:
// content localization is a lookup, with no cache and no model behind it.
vi.mock("../i18n", () => ({ serverI18n: { catalog: vi.fn(() => ({})) } }));

import { serverI18n } from "../i18n";
import {
  isSourceLocale,
  localizeChat,
  localizeGenerated,
  localizeHydration,
  localizeLayout,
  localizeText,
  resolveTranslations,
} from "./translate";

const catalog = serverI18n.catalog as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  catalog.mockReturnValue({});
});

const authored = (...texts: string[]) =>
  texts.map((text) => ({ text, origin: "authored" as const }));

describe("isSourceLocale", () => {
  it("is only the source locale itself", () => {
    expect(isSourceLocale("en")).toBe(true);
    expect(isSourceLocale("de")).toBe(false);
    // A variant may carry a catalogue of its own — a shipped en-GB glossary, or
    // the generated pseudo-locale — so it is not treated as the source.
    expect(isSourceLocale("en-GB")).toBe(false);
  });
});

describe("resolveTranslations", () => {
  it("returns what the locale file has", () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    expect(resolveTranslations(authored("Revenue"), "de")).toEqual({ Revenue: "Umsatz" });
  });

  it("omits what it does not have, so the projection leaves English in place", () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    expect(resolveTranslations(authored("Revenue", "Orders"), "de")).toEqual({
      Revenue: "Umsatz",
    });
  });

  it("treats a blank entry as untranslated", () => {
    // Translation tools routinely emit "" for a string nobody has got to yet.
    catalog.mockReturnValue({ Revenue: "" });
    expect(resolveTranslations(authored("Revenue"), "de")).toEqual({});
  });

  it("does nothing at all for the source locale", () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    expect(resolveTranslations(authored("Revenue"), "en")).toEqual({});
    expect(catalog).not.toHaveBeenCalled();
  });

  it("reads the catalogue once for a whole batch", () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    resolveTranslations(authored("Revenue", "Orders", "Customers"), "de");
    expect(catalog).toHaveBeenCalledTimes(1);
  });
});

describe("the projections", () => {
  const layout: PublicLayoutSchema = {
    blueprintId: "bp",
    title: "Sales overview",
    components: [
      {
        id: "c1",
        type: "metric_card",
        title: "Revenue",
        position: { x: 0, y: 0, w: 4, h: 2 },
        priority: "P0",
      },
    ],
  };

  it("returns the very same object for the source locale", () => {
    // Identity, not just equality: English must cost nothing on the hot path.
    expect(localizeLayout(layout, "en")).toBe(layout);
  });

  it("returns the same object when the catalogue has nothing for it", () => {
    expect(localizeLayout(layout, "de")).toBe(layout);
  });

  it("projects a layout without mutating it", () => {
    catalog.mockReturnValue({ "Sales overview": "Verkaufsübersicht", Revenue: "Umsatz" });
    const out = localizeLayout(layout, "de");
    expect(out.title).toBe("Verkaufsübersicht");
    expect(out.components[0].title).toBe("Umsatz");
    expect(layout.title).toBe("Sales overview");
  });

  it("resolves a hydration batch in one pass across every widget", () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    const data: CanonicalDataShape = { type: "metric", value: 1, label: "Revenue" };
    const out = localizeHydration(
      {
        batchId: "b",
        results: [
          { componentId: "c1", opaqueHandle: "OPQ_1", status: "SUCCESS", data },
          { componentId: "c2", opaqueHandle: "OPQ_2", status: "SUCCESS", data },
          { componentId: "c3", opaqueHandle: "OPQ_3", status: "ERROR", error: "boom" },
        ],
      },
      "de"
    );
    expect((out.results[0].data as { label: string }).label).toBe("Umsatz");
    expect((out.results[1].data as { label: string }).label).toBe("Umsatz");
    expect(out.results[2].data).toBeUndefined();
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it("leaves the user's own messages exactly as they typed them", () => {
    catalog.mockReturnValue({ "Added a chart": "Diagramm hinzugefügt", Revenue: "Umsatz" });
    const out = localizeChat(
      [
        { id: "1", author: "user", text: "Revenue" },
        { id: "2", author: "agent", text: "Added a chart" },
      ],
      "de"
    );
    expect(out[0].text).toBe("Revenue");
    expect(out[1].text).toBe("Diagramm hinzugefügt");
  });
});

describe("structured messages never reach the wire", () => {
  const keyed: PublicLayoutSchema = {
    blueprintId: "bp",
    title: { kind: "localized", key: "dashboard.title", defaultMessage: "Sales overview" },
    components: [
      {
        id: "c1",
        type: "metric_card",
        title: { kind: "localized", key: "kpi.revenue", defaultMessage: "Revenue" },
        position: { x: 0, y: 0, w: 4, h: 2 },
        priority: "P0",
      },
    ],
  };

  it("flattens to plain text even in English, where nothing is translated", () => {
    // The key is an internal name. If English skipped flattening — the obvious
    // optimization — a reader would see "kpi.revenue" on screen (Invariant 4).
    const out = localizeLayout(keyed, "en");
    expect(out.title).toBe("Sales overview");
    expect(out.components[0].title).toBe("Revenue");
  });

  it("prefers the key over the English text when the catalogue has both", () => {
    catalog.mockReturnValue({ "kpi.revenue": "Umsatz (Schlüssel)", Revenue: "Umsatz (Text)" });
    const out = localizeLayout(keyed, "de");
    expect(out.components[0].title).toBe("Umsatz (Schlüssel)");
  });

  it("still resolves through the English text where no key entry exists", () => {
    // What makes adopting keys incremental: entries already shipped keep working.
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    expect(localizeLayout(keyed, "de").components[0].title).toBe("Umsatz");
  });

  it("falls back to the defaultMessage rather than exposing the key", () => {
    catalog.mockReturnValue({});
    const out = localizeLayout(keyed, "de");
    expect(out.components[0].title).toBe("Revenue");
    expect(JSON.stringify(out)).not.toContain("kpi.revenue");
  });

  it("flattens through localizeGenerated too, in every locale", () => {
    catalog.mockReturnValue({});
    for (const locale of ["en", "de"]) {
      const body = localizeGenerated(
        { layout: keyed, checkpoints: [{ id: "ck", layout: keyed }] },
        locale
      );
      const json = JSON.stringify(body);
      expect(json).not.toContain('"kind":"localized"');
      expect(json).not.toContain("kpi.revenue");
    }
  });
});

describe("a stored filter fed by another node never reaches the wire (spec §3.3)", () => {
  const leaked = {
    name: "skus",
    label: "Skus",
    kind: "text" as const,
    control: "param" as const,
    multi: true,
    required: false,
    appliesTo: ["c1"],
    scope: "widget" as const,
    value: ["{{nodes.top_products.output.rows[0].sku}}"],
  };
  const stored: PublicLayoutSchema = {
    blueprintId: "bp",
    title: "Stock",
    components: [
      { id: "c1", type: "data_table", position: { x: 0, y: 0, w: 4, h: 2 }, priority: "P0" },
    ],
    filters: { dashboard: [], byComponent: { c1: [leaked] } },
  };

  it("localizeLayout and localizeGenerated drop it, in every locale", () => {
    for (const locale of ["en", "de"]) {
      expect(JSON.stringify(localizeLayout(stored, locale))).not.toContain("{{nodes.");
      const body = localizeGenerated(
        { layout: stored, checkpoints: [{ id: "ck", layout: stored }] },
        locale
      );
      expect(JSON.stringify(body)).not.toContain("{{nodes.");
    }
  });
});

describe("localizeGenerated — the write paths return the artifact they just made", () => {
  const layout: PublicLayoutSchema = {
    blueprintId: "bp",
    title: "Sales overview",
    components: [
      {
        id: "c1",
        type: "data_table",
        title: "Top products",
        position: { x: 0, y: 0, w: 6, h: 4 },
        priority: "P0",
        opaqueHandle: "OPQ_1",
      },
    ],
  };

  it("covers a layout, its data and the agent's summary in one lookup", () => {
    catalog.mockReturnValue({
      "Sales overview": "Verkaufsübersicht",
      "Top products": "Top-Produkte",
      Product: "Produkt",
      "Built the dashboard.": "Dashboard erstellt.",
    });
    const out = localizeGenerated(
      {
        layout,
        agentSummary: "Built the dashboard.",
        data: {
          OPQ_1: { type: "table", columns: ["Product"], rows: [["Acme", 1]] },
        } as Record<string, CanonicalDataShape>,
      },
      "de"
    );
    expect(out.layout.title).toBe("Verkaufsübersicht");
    expect(out.layout.components[0].title).toBe("Top-Produkte");
    expect(out.agentSummary).toBe("Dashboard erstellt.");
    expect((out.data.OPQ_1 as { columns: string[] }).columns).toEqual(["Produkt"]);
    // The rows are data and stay verbatim, in every language.
    expect((out.data.OPQ_1 as { rows: unknown[][] }).rows).toEqual([["Acme", 1]]);
    // One catalogue read for the whole body, not one per field.
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it("covers the checkpoint list the history drawer renders", () => {
    catalog.mockReturnValue({ "Sales overview": "Verkaufsübersicht" });
    const out = localizeGenerated({ checkpoints: [{ id: "ck1", layout }] }, "de");
    expect(out.checkpoints[0].layout.title).toBe("Verkaufsübersicht");
  });

  it("passes a body with no generated content straight through", () => {
    const body = { published: true, publicToken: "tok" };
    expect(localizeGenerated(body, "de")).toBe(body);
  });

  it("is a no-op for the source locale", () => {
    const body = { layout };
    expect(localizeGenerated(body, "en")).toBe(body);
  });
});

describe("the round trip: a catalogue keyed as the Specification asked", () => {
  // The defect this exists for. `specFromLayout` mints `widget.gross_revenue`
  // and the handoff package tells the translation team to key by it. Before
  // this, the renderer looked up "Gross revenue" — so a file keyed exactly as
  // instructed resolved NOTHING, the page rendered English, and every check
  // upstream reported full coverage.
  const layout: PublicLayoutSchema = {
    blueprintId: "bp",
    title: "Sales overview",
    components: [
      {
        id: "c1",
        type: "metric_card",
        title: "Gross revenue",
        position: { x: 0, y: 0, w: 4, h: 2 },
        priority: "P0",
      },
    ],
  };

  it("resolves a bare-string layout against minted keys", () => {
    catalog.mockReturnValue({
      "dashboard.sales_overview": "Verkaufsübersicht",
      "widget.gross_revenue": "Bruttoumsatz",
    });
    const out = localizeLayout(layout, "de");
    expect(out.title).toBe("Verkaufsübersicht");
    expect(out.components[0].title).toBe("Bruttoumsatz");
  });

  it("still resolves an English-keyed catalogue, which is what already ships", () => {
    catalog.mockReturnValue({ "Sales overview": "Verkaufsübersicht" });
    expect(localizeLayout(layout, "de").title).toBe("Verkaufsübersicht");
  });

  it("prefers the minted key when a catalogue somehow has both", () => {
    catalog.mockReturnValue({
      "dashboard.sales_overview": "aus dem Schlüssel",
      "Sales overview": "aus dem Text",
    });
    expect(localizeLayout(layout, "de").title).toBe("aus dem Schlüssel");
  });
});

// A translation map is keyed by text a model wrote. Text that names an Object.prototype
// member is still just text: it must never resolve to the inherited member (which drops the
// string from the JSON) and a `__proto__` entry must land as an entry, not a prototype.
describe("text that names an Object.prototype member", () => {
  const PROTO_NAMES = ["constructor", "__proto__", "toString"];

  it("passes through untranslated when the catalogue has no entry", () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    for (const name of PROTO_NAMES) expect(localizeText(name, "de")).toBe(name);
    const chat = localizeChat(
      PROTO_NAMES.map((text, i) => ({
        id: String(i),
        author: "agent" as const,
        text,
        action: { label: text, prompt: "p" },
      })),
      "de"
    );
    for (const [i, m] of chat.entries()) {
      expect(m.text).toBe(PROTO_NAMES[i]);
      expect((m.action as { label: string }).label).toBe(PROTO_NAMES[i]);
    }
    for (const name of PROTO_NAMES) {
      catalog.mockReturnValue({ "Sales overview": "Verkaufsübersicht" });
      const out = localizeGenerated(
        {
          layout: { blueprintId: "b", title: "Sales overview", components: [] },
          agentSummary: name,
        },
        "de"
      );
      expect(out.agentSummary).toBe(name);
      expect(out.layout.title).toBe("Verkaufsübersicht");
    }
  });

  it("translates when the catalogue HAS an entry — `__proto__` included, as an own entry", () => {
    catalog.mockReturnValue(
      JSON.parse('{"constructor":"Konstruktor","__proto__":"Prototyp","toString":"zuText"}')
    );
    const map = resolveTranslations(
      PROTO_NAMES.map((text) => ({ text, origin: "authored" as const })),
      "de"
    );
    expect(Object.hasOwn(map, "__proto__")).toBe(true);
    expect(map.__proto__).toBe("Prototyp");
    expect(localizeText("constructor", "de")).toBe("Konstruktor");
    expect(localizeText("__proto__", "de")).toBe("Prototyp");
    expect(localizeText("toString", "de")).toBe("zuText");
  });

  it("the source locale's empty map resolves nothing either", () => {
    const map = resolveTranslations([{ text: "constructor", origin: "authored" }], "en");
    expect(map.constructor).toBeUndefined();
    expect(map.toString).toBeUndefined();
  });
});
