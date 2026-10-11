import type { CanonicalDataShape } from "@genui/shared";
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

describe("localizeGenerated — the write paths return the artifact they just made", () => {
  it("covers the data and the agent's summary in one lookup", () => {
    catalog.mockReturnValue({
      Product: "Produkt",
      "Built the dashboard.": "Dashboard erstellt.",
    });
    const out = localizeGenerated(
      {
        agentSummary: "Built the dashboard.",
        data: {
          OPQ_1: { type: "table", columns: ["Product"], rows: [["Acme", 1]] },
        } as Record<string, CanonicalDataShape>,
      },
      "de"
    );
    expect(out.agentSummary).toBe("Dashboard erstellt.");
    expect((out.data.OPQ_1 as { columns: string[] }).columns).toEqual(["Produkt"]);
    // The rows are data and stay verbatim, in every language.
    expect((out.data.OPQ_1 as { rows: unknown[][] }).rows).toEqual([["Acme", 1]]);
    // One catalogue read for the whole body, not one per field.
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it("passes a body with no generated content straight through", () => {
    const body = { published: true, publicToken: "tok" };
    expect(localizeGenerated(body, "de")).toBe(body);
  });

  it("is a no-op for the source locale", () => {
    const body = { agentSummary: "Built the dashboard." };
    expect(localizeGenerated(body, "en")).toBe(body);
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
      const out = localizeGenerated({ agentSummary: name }, "de");
      expect(out.agentSummary).toBe(name);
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
