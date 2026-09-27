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

describe("resolveParams — control-panel filter overrides", () => {
  const overrides = (o: Record<string, unknown>) => (n: ManifestNode) =>
    resolveParams(n, empty, "alice", now, undefined, o);

  it("overrides a parameter the node declares", () => {
    const out = overrides({ region: "EMEA" })(node({ from: "$now-7d", to: "$now", region: "NA" }));
    expect(out.region).toBe("EMEA");
    expect(out.from).toBe(new Date("2026-07-13T12:00:00Z").toISOString()); // still resolves tokens
  });

  it("ignores an override for a parameter the node does NOT declare", () => {
    const out = overrides({ region: "EMEA" })(node({ from: "$now-7d", to: "$now" }));
    expect(out.region).toBeUndefined(); // never injects an arg the tool won't accept
  });

  // The point of capturing the tool's whole accepted surface: a dashboard can be
  // filtered by a dimension the composer never baked, without ever sending a
  // tool an argument it does not accept.
  it("overrides a parameter the tool accepts but the plan never baked", () => {
    const unbaked = {
      ...node({ from: "$now-7d", to: "$now" }),
      filterable: ["region", "category"],
    };
    expect(overrides({ region: "EMEA" })(unbaked).region).toBe("EMEA");
  });

  it("still refuses a parameter that is neither baked nor filterable", () => {
    const unbaked = { ...node({ from: "$now-7d", to: "$now" }), filterable: ["category"] };
    expect(overrides({ region: "EMEA" })(unbaked).region).toBeUndefined();
  });

  it("treats a blank value as 'clear the filter' — the baked default is kept", () => {
    expect(overrides({ region: "" })(node({ region: "NA" })).region).toBe("NA");
    expect(overrides({ region: [] })(node({ region: "NA" })).region).toBe("NA");
  });

  it("applies a multiselect array override", () => {
    const out = overrides({ category: ["Lighting", "Kitchen"] })(node({ category: "Furniture" }));
    expect(out.category).toEqual(["Lighting", "Kitchen"]);
  });

  // An argument fed by another node is a graph edge, not a filter: overriding it would cut the
  // dependency. Refused whether the template is the whole value or nested in a list/object, and
  // even when a pre-fix `filterable` set names it — matching the Experience path's overridables.
  it("refuses an override of an argument fed by a node template, bare or nested", () => {
    const skus = ["{{nodes.top.output.rows[0].sku}}", "{{nodes.top.output.rows[1].sku}}"];
    const templated = {
      ...node({
        region: "NA",
        category: "{{nodes.top.output.rows[0].category}}",
        skus,
        scope: { ids: ["{{nodes.top.output.rows[0].id}}"] },
      }),
      filterable: ["category", "skus", "scope", "region"],
    };
    const rows = new Map<string, unknown>([
      ["top", { rows: [{ sku: "A", category: "Lamps", id: "i1" }, { sku: "B" }] }],
    ]);
    const out = resolveParams(templated, rows, "alice", now, undefined, {
      category: "Kitchen",
      skus: ["Z"],
      scope: { ids: ["x"] },
      region: "EMEA",
    });
    expect(out.category).toBe("Lamps");
    expect(out.skus).toEqual(["A", "B"]);
    expect(out.scope).toEqual({ ids: ["i1"] });
    expect(out.region).toBe("EMEA"); // a plain argument still filters
  });

  it("never treats an inherited Object.prototype member as a declared parameter", () => {
    const out = overrides({ constructor: "x", toString: "y" })(node({ region: "NA" }));
    expect(Object.hasOwn(out, "constructor")).toBe(false);
    expect(Object.hasOwn(out, "toString")).toBe(false);
  });

  it("never lets an override spoof __user (the viewer identity wins)", () => {
    const out = overrides({ __user: "bob" })(node({ region: "NA" }));
    expect(out.__user).toBe("alice");
  });
});
