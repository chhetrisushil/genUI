import { beforeEach, describe, expect, it } from "vitest";
import {
  localizationReport,
  recordLocalizationDemand,
  recordLocalizationEvent,
  resetLocalizationTelemetry,
} from "./localization";

beforeEach(() => resetLocalizationTelemetry());

describe("aggregating misses", () => {
  it("counts repeats of the same gap instead of listing them", () => {
    // The reason this is counters and not events: 500 rows of one dashboard
    // must not become 500 records that all say the same thing.
    for (let i = 0; i < 500; i++) {
      recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "dashboard.revenue" });
    }
    const { top } = localizationReport();
    expect(top).toHaveLength(1);
    expect(top[0]).toMatchObject({ key: "dashboard.revenue", locale: "de", count: 500 });
  });

  it("keeps distinct locales, keys and reasons apart", () => {
    recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "a" });
    recordLocalizationEvent({ kind: "key_missing", locale: "fr", key: "a" });
    recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "b" });
    recordLocalizationEvent({ kind: "invalid_message", locale: "de", key: "a" });
    expect(localizationReport().top).toHaveLength(4);
  });

  it("orders by how often a gap is actually hit", () => {
    recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "rare" });
    for (let i = 0; i < 10; i++) {
      recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "common" });
    }
    expect(localizationReport().top[0].key).toBe("common");
  });
});

describe("coverage", () => {
  it("turns counts into a rate", () => {
    recordLocalizationDemand("de", 100, 25);
    const de = localizationReport().locales.find((l) => l.locale === "de");
    expect(de).toMatchObject({ requested: 100, fallbacks: 25, coverage: 0.75 });
  });

  it("accumulates across requests", () => {
    recordLocalizationDemand("de", 10, 5);
    recordLocalizationDemand("de", 10, 0);
    const de = localizationReport().locales.find((l) => l.locale === "de");
    expect(de).toMatchObject({ requested: 20, fallbacks: 5, coverage: 0.75 });
  });

  it("reports the worst-covered locale first — the one needing attention", () => {
    recordLocalizationDemand("de", 10, 1);
    recordLocalizationDemand("fr", 10, 9);
    expect(localizationReport().locales[0].locale).toBe("fr");
  });

  it("treats an idle locale as covered, not as an outage", () => {
    recordLocalizationDemand("ja", 0, 0);
    expect(localizationReport().locales.find((l) => l.locale === "ja")?.coverage).toBe(1);
  });

  it("names the keys to hand a translator", () => {
    recordLocalizationDemand("de", 2, 2);
    recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "dashboard.revenue" });
    recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "actions.export" });
    const de = localizationReport().locales.find((l) => l.locale === "de");
    expect(de?.missingKeys).toEqual(
      expect.arrayContaining(["dashboard.revenue", "actions.export"])
    );
  });
});

describe("bounded, and honest about it", () => {
  it("does not grow without limit, and says how much it dropped", () => {
    for (let i = 0; i < 6_000; i++) {
      recordLocalizationEvent({ kind: "key_missing", locale: "de", key: `key.${i}` });
    }
    const report = localizationReport(10_000);
    expect(report.top.length).toBeLessThanOrEqual(5_000);
    // Silently truncating would read as "only 5000 gaps exist".
    expect(report.droppedTriples).toBeGreaterThan(0);
  });

  it("keeps a gap that is still happening over one that fired once", () => {
    recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "recurring" });
    // Fill past the cap, touching the recurring key as we go.
    for (let i = 0; i < 6_000; i++) {
      recordLocalizationEvent({ kind: "key_missing", locale: "de", key: `filler.${i}` });
      if (i % 100 === 0) {
        recordLocalizationEvent({ kind: "key_missing", locale: "de", key: "recurring" });
      }
    }
    const keys = localizationReport(10_000).top.map((a) => a.key);
    expect(keys).toContain("recurring");
  });
});

describe("recording never breaks a render", () => {
  it("survives a hostile event object", () => {
    const hostile = {
      kind: "key_missing" as const,
      locale: "de",
      get key(): string {
        throw new Error("boom");
      },
    };
    expect(() => recordLocalizationEvent(hostile)).not.toThrow();
  });
});
