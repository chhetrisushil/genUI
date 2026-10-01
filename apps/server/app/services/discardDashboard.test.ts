import { describe, expect, it, vi } from "vitest";
import { discardEmptyDashboard } from "./discardDashboard";

describe("discardEmptyDashboard", () => {
  it("removes the row", async () => {
    const remove = vi.fn(async () => {});
    await discardEmptyDashboard("dash_1", remove);
    expect(remove).toHaveBeenCalledWith("dash_1");
  });

  it("logs a failed cleanup and does not throw, so the original error stays the one surfaced", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(discardEmptyDashboard("dash_2", remove)).resolves.toBeUndefined();
    expect(String(logged.mock.calls[0]?.[0])).toContain("dash_2");
    logged.mockRestore();
  });
});
