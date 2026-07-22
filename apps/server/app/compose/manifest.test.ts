import { describe, expect, it } from "vitest";
import { resolveParams } from "./manifest";
import type { ManifestNode } from "./manifest";

const node = (params: Record<string, unknown>): ManifestNode => ({
  id: "n",
  componentId: "n",
  componentType: "timeseries_chart",
  outputHandle: "OPQ_1",
  tool: "sales.revenue_timeseries",
  params,
  dependsOn: [],
  expectedSchemaHash: "",
  reshape: {},
  priority: "P0",
});

const now = new Date("2026-07-20T12:00:00Z");
const empty = new Map<string, unknown>();

describe("resolveParams — time-window override", () => {
  it("without a range, resolves baked tokens against now and keeps granularity", () => {
    const out = resolveParams(
      node({ from: "$now-7d", to: "$now", granularity: "day" }),
      empty,
      "alice",
      now
    );
    expect(out.to).toBe(now.toISOString());
    expect(out.from).toBe(new Date("2026-07-13T12:00:00Z").toISOString());
    expect(out.granularity).toBe("day"); // untouched
    expect(out.__user).toBe("alice");
  });

  it("with a range, overrides $now→to and $now-Nx→from", () => {
    const range = { fromIso: "2026-01-01T00:00:00.000Z", toIso: "2026-04-01T00:00:00.000Z" };
    const out = resolveParams(node({ from: "$now-7d", to: "$now" }), empty, "alice", now, range);
    expect(out.from).toBe(range.fromIso);
    expect(out.to).toBe(range.toIso);
  });

  it("adapts granularity to the overridden span (hour ≤3d, day ≤90d, week beyond)", () => {
    const mk = (fromIso: string, toIso: string) =>
      resolveParams(node({ from: "$now-7d", to: "$now", granularity: "day" }), empty, "a", now, {
        fromIso,
        toIso,
      }).granularity;
    expect(mk("2026-07-19T12:00:00Z", "2026-07-20T12:00:00Z")).toBe("hour"); // 1d
    expect(mk("2026-07-13T12:00:00Z", "2026-07-20T12:00:00Z")).toBe("day"); // 7d
    expect(mk("2026-04-21T12:00:00Z", "2026-07-20T12:00:00Z")).toBe("day"); // 90d
    expect(mk("2025-07-20T12:00:00Z", "2026-07-20T12:00:00Z")).toBe("week"); // 365d
  });

  it("only adapts widgets that actually have a granularity param", () => {
    const out = resolveParams(
      node({ from: "$now-7d", to: "$now", low_stock_only: true }),
      empty,
      "a",
      now,
      {
        fromIso: "2025-07-20T12:00:00Z",
        toIso: "2026-07-20T12:00:00Z",
      }
    );
    expect(out.granularity).toBeUndefined();
    expect(out.low_stock_only).toBe(true);
  });
});
