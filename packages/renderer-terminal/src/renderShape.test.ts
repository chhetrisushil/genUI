import type { UIComponent } from "@genui/shared";
import type { HydrationState } from "@genui/ui-sdk";
import { describe, expect, it } from "vitest";
import { renderShape } from "./renderShape.js";

function comp(overrides: Partial<UIComponent> = {}): UIComponent {
  return {
    id: "c1",
    type: "metric_card",
    title: "Revenue",
    position: { x: 0, y: 0, w: 4, h: 2 },
    priority: "P0",
    ...overrides,
  };
}

describe("renderShape", () => {
  it("renders non-ready states with the title", () => {
    expect(renderShape(comp(), { status: "idle" })).toContain("Revenue");
    expect(renderShape(comp(), { status: "loading" })).toContain("loading");
    expect(renderShape(comp(), { status: "error", error: "boom" })).toContain("boom");
    const empty = renderShape(comp(), { status: "empty" });
    expect(empty).toContain("Revenue");
    expect(empty).toContain("No data");
    expect(empty).not.toContain("✗");
  });

  it("renders a metric with value, unit and delta", () => {
    const out = renderShape(comp(), {
      status: "ready",
      data: { type: "metric", value: 1234, unit: "USD", deltaPct: 12 },
    });
    expect(out).toContain("Revenue");
    expect(out).toContain("1.2k");
    expect(out).toContain("USD");
    expect(out).toContain("12%");
  });

  it("renders a status with a level icon and headline", () => {
    const out = renderShape(comp({ title: "Health" }), {
      status: "ready",
      data: { type: "status", level: "critical", headline: "DB down", detail: "primary" },
    });
    expect(out).toContain("Health");
    expect(out).toContain("DB down");
    expect(out).toContain("primary");
  });

  it("renders a table with a header and bounded rows", () => {
    const rows = Array.from({ length: 8 }, (_v, i) => [`r${i}`, i]);
    const out = renderShape(comp({ title: "Top" }), {
      status: "ready",
      data: { type: "table", columns: ["name", "n"], rows },
    });
    expect(out).toContain("name | n");
    expect(out).toContain("more row(s)"); // capped at 5, 3 more noted
  });

  it("renders a timeseries as a sparkline with the last value", () => {
    const out = renderShape(comp({ title: "Latency" }), {
      status: "ready",
      data: {
        type: "timeseries",
        series: [
          {
            label: "p99",
            unit: "ms",
            points: [
              { timestamp: "t0", value: 10 },
              { timestamp: "t1", value: 20 },
              { timestamp: "t2", value: 15 },
            ],
          },
        ],
      },
    });
    expect(out).toContain("p99");
    expect(out).toContain("15"); // last value
    expect(out).toContain("ms");
  });

  it("marks repaired data", () => {
    const state: HydrationState = {
      status: "ready",
      data: { type: "metric", value: 1 },
      repaired: true,
    };
    expect(renderShape(comp(), state)).toContain("repaired");
  });
});
