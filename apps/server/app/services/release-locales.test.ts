import type { Experience } from "@loomwork/ui-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the catalogue source is mocked: everything else under test is real, and
// the point of these is what happens when the catalogues say certain things.
vi.mock("../i18n", () => ({
  serverI18n: { available: vi.fn(() => ["en"]), catalog: vi.fn(() => ({})) },
}));

import { serverI18n } from "../i18n";
import { evaluateReleaseLocales } from "./release-locales";

const available = serverI18n.available as unknown as ReturnType<typeof vi.fn>;
const catalog = serverI18n.catalog as unknown as ReturnType<typeof vi.fn>;

function blueprint(...titles: string[]): Experience {
  return {
    experienceId: "bp1",
    versionHash: "sha256:v1",
    parents: [],
    intent: { objective: "t", source: "user" },
    root: {
      id: "root",
      order: "U",
      kind: "container",
      direction: "grid",
      span: 12,
      children: titles.map((title, i) => ({
        id: `w${i}`,
        order: "G",
        kind: "semantic" as const,
        type: "metric_card",
        typeVersion: "1.0.0",
        span: 6,
        label: { key: title, fallback: title },
        props: {},
      })),
    },
    providers: {},
    vocabularyFloor: { types: [] },
    meta: { author: "u", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
  } as Experience;
}

beforeEach(() => {
  vi.clearAllMocks();
  available.mockReturnValue(["en"]);
  catalog.mockReturnValue({});
});

describe("readiness of the locales a policy names", () => {
  it("blocks when a required locale has no catalogue at all", () => {
    const result = evaluateReleaseLocales(blueprint("Revenue"), { requiredLocales: ["de-DE"] });
    expect(result.allowed).toBe(false);
    expect(result.locales[0]).toMatchObject({ locale: "de-DE", readiness: "missing" });
  });

  it("allows when the required locale covers this blueprint's strings", () => {
    available.mockReturnValue(["en", "de"]);
    catalog.mockReturnValue({ "widget.revenue": "Umsatz", "widget.orders": "Bestellungen" });
    const result = evaluateReleaseLocales(blueprint("Revenue", "Orders"), {
      requiredLocales: ["de"],
    });
    expect(result.allowed).toBe(true);
  });

  it("blocks when the required locale covers only part of them", () => {
    available.mockReturnValue(["en", "de"]);
    catalog.mockReturnValue({ "widget.revenue": "Umsatz" });
    const result = evaluateReleaseLocales(blueprint("Revenue", "Orders"), {
      requiredLocales: ["de"],
    });
    expect(result.allowed).toBe(false);
    expect(result.blockers[0]).toMatch(/50% translated/);
  });
});

describe("coverage is judged against THIS blueprint, not the whole catalogue", () => {
  it("does not block a dashboard on strings it does not contain", () => {
    // The design point. A dashboard using two of a thousand product strings is
    // ready in German when those two are translated; gating it on the other 998
    // would block a release on text the page never renders.
    available.mockReturnValue(["en", "de"]);
    catalog.mockReturnValue({ "widget.revenue": "Umsatz", "widget.orders": "Bestellungen" });
    const small = blueprint("Revenue", "Orders");
    expect(evaluateReleaseLocales(small, { requiredLocales: ["de"] }).allowed).toBe(true);

    // The same catalogue against a blueprint that DOES use more of it blocks.
    const larger = blueprint("Revenue", "Orders", "Customers", "Refunds");
    expect(evaluateReleaseLocales(larger, { requiredLocales: ["de"] }).allowed).toBe(false);
  });
});

describe("optional locales", () => {
  it("are reported but never block", () => {
    available.mockReturnValue(["en", "fr"]);
    catalog.mockReturnValue({});
    const result = evaluateReleaseLocales(blueprint("Revenue"), {
      requiredLocales: [],
      optionalLocales: ["fr"],
    });
    expect(result.allowed).toBe(true);
    expect(result.locales.find((l) => l.locale === "fr")?.required).toBe(false);
  });
});
