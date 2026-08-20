import { beforeEach, describe, expect, it, vi } from "vitest";

// The stores and the resolver are mocked: what is worth testing here is the
// POLICY — which locales get warmed, that a warm never blocks or breaks a publish,
// and that a burst of publishes cannot storm the model.
vi.mock("../i18n", () => ({
  serverI18n: { available: vi.fn(() => ["en", "de", "fr"]) },
}));
vi.mock("./translate", () => ({ resolveTranslations: vi.fn(async () => ({})) }));
vi.mock("../store/dashboards", () => ({ getCheckpoint: vi.fn() }));
vi.mock("./dashboards", () => ({ hydrateAll: vi.fn() }));
vi.mock("../store/blueprints", () => ({ getVersion: vi.fn() }));
vi.mock("./hydrate", () => ({ hydrateBlueprint: vi.fn() }));

import { serverI18n } from "../i18n";
import { getCheckpoint } from "../store/dashboards";
import { hydrateAll } from "./dashboards";
import { prewarmIdle, prewarmLocales, prewarmPublishedDashboard } from "./prewarm";
import { resolveTranslations } from "./translate";

const available = serverI18n.available as unknown as ReturnType<typeof vi.fn>;
const resolve = resolveTranslations as unknown as ReturnType<typeof vi.fn>;
const checkpoint = getCheckpoint as unknown as ReturnType<typeof vi.fn>;
const hydrate = hydrateAll as unknown as ReturnType<typeof vi.fn>;

const LAYOUT = {
  blueprintId: "bp",
  title: "Sales overview",
  components: [
    {
      id: "c1",
      type: "metric_card",
      title: "Revenue",
      position: { x: 0, y: 0, w: 4, h: 2 },
      priority: "P0" as const,
      opaqueHandle: "OPQ_1",
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  available.mockReturnValue(["en", "de", "fr"]);
  resolve.mockResolvedValue({});
  checkpoint.mockResolvedValue({ id: "ck1", layout: LAYOUT });
  hydrate.mockResolvedValue({});
  // Empty means "the default": every supported locale.
  process.env.GENUI_PREWARM_LOCALES = "";
});

describe("prewarmLocales", () => {
  it("defaults to every supported locale — those are the ones a viewer can pick", () => {
    expect(prewarmLocales()).toEqual(["de", "fr"]);
  });

  it("never includes English or its variants: there is nothing to translate", () => {
    available.mockReturnValue(["en", "en-GB", "en-XA", "de"]);
    expect(prewarmLocales()).toEqual(["de"]);
  });

  it("can be narrowed to the locales worth paying for ahead of time", () => {
    process.env.GENUI_PREWARM_LOCALES = "de, fr";
    expect(prewarmLocales()).toEqual(["de", "fr"]);
  });

  it("can be turned off, leaving the lazy path to do its job", () => {
    process.env.GENUI_PREWARM_LOCALES = "off";
    expect(prewarmLocales()).toEqual([]);
  });
});

describe("warming a published dashboard", () => {
  it("returns immediately — a publish must not wait on a translation", () => {
    // The call is synchronous and the work happens after; nothing here is awaited
    // by the route that triggered it.
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("resolves the page's strings once per locale", async () => {
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    await prewarmIdle();

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls.map((c) => c[1])).toEqual(["de", "fr"]);
    const items = resolve.mock.calls[0][0] as { text: string }[];
    expect(items.map((i) => i.text)).toEqual(expect.arrayContaining(["Sales overview", "Revenue"]));
  });

  it("hydrates once and reuses it across locales — data does not vary by language", async () => {
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    await prewarmIdle();
    expect(hydrate).toHaveBeenCalledTimes(1);
  });

  it("includes the measure names a first viewer would also be waiting on", async () => {
    hydrate.mockResolvedValue({
      OPQ_1: { type: "timeseries", series: [{ label: "Orders", points: [] }] },
    });
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    await prewarmIdle();
    const items = resolve.mock.calls[0][0] as { text: string; origin: string }[];
    expect(items.find((i) => i.text === "Orders")?.origin).toBe("data");
  });

  it("still warms the titles when the data source is down", async () => {
    hydrate.mockRejectedValue(new Error("tool unavailable"));
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    await prewarmIdle();

    expect(resolve).toHaveBeenCalledTimes(2);
    const items = resolve.mock.calls[0][0] as { text: string }[];
    expect(items.map((i) => i.text)).toContain("Sales overview");
  });

  it("swallows a failed warm — a publish is not broken by one", async () => {
    resolve.mockRejectedValue(new Error("no quota"));
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    await expect(prewarmIdle()).resolves.toBeUndefined();
  });

  it("does nothing at all when warming is off", async () => {
    process.env.GENUI_PREWARM_LOCALES = "off";
    prewarmPublishedDashboard({ dashboardId: "d1", checkpointId: "ck1", publisherId: "alice" });
    await prewarmIdle();
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it("runs one job at a time, so a bulk republish cannot storm the model", async () => {
    let running = 0;
    let peak = 0;
    resolve.mockImplementation(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setImmediate(r));
      running--;
      return {};
    });

    for (let i = 0; i < 5; i++) {
      prewarmPublishedDashboard({
        dashboardId: `d${i}`,
        checkpointId: "ck1",
        publisherId: "alice",
      });
    }
    await prewarmIdle();
    expect(peak).toBe(1);
  });
});
