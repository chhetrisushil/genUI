import { describe, expect, it, vi } from "vitest";

const hydrateAll = vi.fn(async () => ({}));
vi.mock("../services/dashboards", () => ({
  hydrateAll: (...a: unknown[]) => (hydrateAll as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("../services/dashboards", () => ({
  hydrateAll: (...a: unknown[]) => (hydrateAll as (...x: unknown[]) => unknown)(...a),
  UserFacingError: class extends Error {
    constructor(
      m: string,
      readonly status: number
    ) {
      super(m);
    }
  },
}));

import { liveViewerData } from "./liveViewerData";

// `liveViewerData` is the one place a frozen-aware route reaches live data; it fails closed.
describe("liveViewerData", () => {
  const head = { id: "ckpt_head", dashboardId: "d1" } as never;

  it("throws 404 for a snapshot recipient's access, before any provider runs", () => {
    expect(() =>
      liveViewerData({ level: "review", frozenCheckpointId: "ckpt_frozen" }, head, "u1")
    ).toThrow(/dashboard not found/);
    expect(hydrateAll).not.toHaveBeenCalled();
  });

  it("hydrates for a live viewer", async () => {
    await liveViewerData({ level: "review" }, head, "u1");
    expect(hydrateAll).toHaveBeenCalledWith(head, "u1");
  });
});
