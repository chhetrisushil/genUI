import type { CanonicalDataShape, PublicLayoutSchema } from "@genui/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The three tiers are mocked so precedence is tested as pure logic — no Postgres,
// no model, no app boot.
vi.mock("../store/translations");
vi.mock("../i18n", () => ({ serverI18n: { catalog: vi.fn(() => ({})) } }));
vi.mock("../config", () => ({ effectRuntime: { invokeTransient: vi.fn() } }));

import { effectRuntime } from "../config";
import { serverI18n } from "../i18n";
import { getTranslations, putTranslations } from "../store/translations";
import {
  isSourceLocale,
  localizeChat,
  localizeHydration,
  localizeLayout,
  resolveTranslations,
} from "./translate";

const catalog = serverI18n.catalog as unknown as ReturnType<typeof vi.fn>;
const cacheRead = getTranslations as unknown as ReturnType<typeof vi.fn>;
const cacheWrite = putTranslations as unknown as ReturnType<typeof vi.fn>;
const model = (effectRuntime as { invokeTransient: unknown }).invokeTransient as ReturnType<
  typeof vi.fn
>;

/** A model reply: the effect returns LlmParsed, keyed by the ids we sent. */
const replies = (fn: (byId: Record<string, string>) => Record<string, string>) =>
  model.mockImplementation(async (_id: string, input: unknown) => {
    const { authored, data } = input as {
      authored: Record<string, string>;
      data: Record<string, string>;
    };
    return { ok: true, value: fn({ ...authored, ...data }) };
  });

beforeEach(() => {
  vi.clearAllMocks();
  catalog.mockReturnValue({});
  cacheRead.mockResolvedValue({});
  cacheWrite.mockResolvedValue(undefined);
  model.mockResolvedValue({ ok: true, value: {} });
});

const authored = (...texts: string[]) =>
  texts.map((text) => ({ text, origin: "authored" as const }));

describe("isSourceLocale", () => {
  it("is only the source locale itself", () => {
    expect(isSourceLocale("en")).toBe(true);
    expect(isSourceLocale("de")).toBe(false);
    // A variant is NOT the source: it may carry a catalogue of its own (a shipped
    // en-GB glossary, or the generated pseudo-locale), which still has to apply.
    // What it does not get is a model call — see the "English variants" tests.
    expect(isSourceLocale("en-GB")).toBe(false);
  });
});

describe("precedence", () => {
  it("prefers the human catalogue over everything else", async () => {
    // The whole point of keying the chrome catalogue by English text: a word the
    // translation team has ruled on governs generated content too.
    catalog.mockReturnValue({ Revenue: "Erlöse" });
    cacheRead.mockResolvedValue({ Revenue: "MACHINE" });

    expect(await resolveTranslations(authored("Revenue"), "de")).toEqual({ Revenue: "Erlöse" });
    expect(model).not.toHaveBeenCalled();
  });

  it("falls to the machine cache when the catalogue has nothing", async () => {
    cacheRead.mockResolvedValue({ Revenue: "Umsatz" });
    expect(await resolveTranslations(authored("Revenue"), "de")).toEqual({ Revenue: "Umsatz" });
    expect(model).not.toHaveBeenCalled();
  });

  it("only asks the model for what neither tier had", async () => {
    catalog.mockReturnValue({ Revenue: "Erlöse" });
    cacheRead.mockResolvedValue({ Orders: "Bestellungen" });
    replies(() => ({ "0": "Kunden" }));

    const out = await resolveTranslations(authored("Revenue", "Orders", "Customers"), "de");
    expect(out).toEqual({ Revenue: "Erlöse", Orders: "Bestellungen", Customers: "Kunden" });

    const [, input] = model.mock.calls[0] as [string, { authored: Record<string, string> }];
    expect(Object.values(input.authored)).toEqual(["Customers"]);
  });

  it("caches what the model returned", async () => {
    replies(() => ({ "0": "Umsatz" }));
    await resolveTranslations(authored("Revenue"), "de");
    expect(cacheWrite).toHaveBeenCalledWith("de", [
      { sourceText: "Revenue", translated: "Umsatz" },
    ]);
  });

  it("does nothing at all for the source locale", async () => {
    expect(await resolveTranslations(authored("Revenue"), "en")).toEqual({});
    expect(cacheRead).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  });
});

describe("provenance", () => {
  it("sends tool-derived text as data so it reaches the model fenced", async () => {
    // ADR 0085: a measure name is bytes a backend chose. It must not arrive
    // interpolated into our instruction message.
    replies(() => ({}));
    await resolveTranslations(
      [
        { text: "Revenue", origin: "data" },
        { text: "Sales overview", origin: "authored" },
      ],
      "de"
    );
    const [, input] = model.mock.calls[0] as [
      string,
      { authored: Record<string, string>; data: Record<string, string> },
    ];
    expect(Object.values(input.data)).toEqual(["Revenue"]);
    expect(Object.values(input.authored)).toEqual(["Sales overview"]);
  });
});

describe("degrading to English", () => {
  it("survives the model being unavailable", async () => {
    model.mockRejectedValue(new Error("no quota"));
    expect(await resolveTranslations(authored("Revenue"), "de")).toEqual({});
  });

  it("survives a refusal or malformed reply", async () => {
    model.mockResolvedValue({ ok: false });
    expect(await resolveTranslations(authored("Revenue"), "de")).toEqual({});
  });

  it("survives the cache being down, and still asks the model", async () => {
    cacheRead.mockRejectedValue(new Error("db down"));
    replies(() => ({ "0": "Umsatz" }));
    expect(await resolveTranslations(authored("Revenue"), "de")).toEqual({ Revenue: "Umsatz" });
  });

  it("ignores ids it never asked about, and empty translations", async () => {
    model.mockResolvedValue({ ok: true, value: { "0": "   ", "99": "injected" } });
    expect(await resolveTranslations(authored("Revenue"), "de")).toEqual({});
  });

  it("skips strings with no letters rather than paying to translate them", async () => {
    expect(await resolveTranslations(authored("42", "—", "%"), "de")).toEqual({});
    expect(model).not.toHaveBeenCalled();
  });
});

describe("single-flight", () => {
  it("shares one model call between concurrent viewers of a cold page", async () => {
    // Hold the call open so the second caller arrives while the first is in flight
    // — the only window in which sharing can be observed.
    let release: (v: unknown) => void = () => {};
    const held = new Promise((r) => {
      release = r;
    });
    model.mockReturnValue(held);

    const a = resolveTranslations(authored("Revenue"), "de");
    const b = resolveTranslations(authored("Revenue"), "de");
    // Let both get past the catalogue and cache reads and reach the model.
    await new Promise((r) => setImmediate(r));
    release({ ok: true, value: { "0": "Umsatz" } });

    expect(await a).toEqual({ Revenue: "Umsatz" });
    expect(await b).toEqual({ Revenue: "Umsatz" });
    expect(model).toHaveBeenCalledTimes(1);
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

  it("returns the very same object for the source locale", async () => {
    // Identity, not just equality: English must cost nothing on the hot path.
    expect(await localizeLayout(layout, "en")).toBe(layout);
  });

  it("returns the same object when nothing could be translated", async () => {
    expect(await localizeLayout(layout, "de")).toBe(layout);
  });

  it("projects a layout without mutating it", async () => {
    catalog.mockReturnValue({ "Sales overview": "Verkaufsübersicht", Revenue: "Umsatz" });
    const out = await localizeLayout(layout, "de");
    expect(out.title).toBe("Verkaufsübersicht");
    expect(out.components[0].title).toBe("Umsatz");
    expect(layout.title).toBe("Sales overview");
  });

  it("resolves a hydration batch in one pass across every widget", async () => {
    catalog.mockReturnValue({ Revenue: "Umsatz" });
    const data: CanonicalDataShape = { type: "metric", value: 1, label: "Revenue" };
    const out = await localizeHydration(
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
    // One catalogue read for the batch, not one per widget.
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it("leaves the user's own messages exactly as they typed them", async () => {
    catalog.mockReturnValue({ "Added a chart": "Diagramm hinzugefügt", Revenue: "Umsatz" });
    const out = await localizeChat(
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

describe("English variants", () => {
  it("still applies a catalogue, so the pseudo-locale reaches generated content", async () => {
    // en-XA is the generated pseudo-locale: it must pseudo-localize a dashboard's
    // own words too, or a QA pass would see half a translated page.
    catalog.mockReturnValue({ Revenue: "[Řéṽéñúé··]" });
    expect(await resolveTranslations(authored("Revenue"), "en-XA")).toEqual({
      Revenue: "[Řéṽéñúé··]",
    });
  });

  it("never spends a model call translating English into English", async () => {
    await resolveTranslations(authored("Revenue"), "en-GB");
    expect(model).not.toHaveBeenCalled();
  });
});
