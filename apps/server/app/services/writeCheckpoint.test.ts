// apps/server/app/services/writeCheckpoint.test.ts
import { describe, expect, it, vi } from "vitest";

// DB-free: nothing may reach the store when the reverse projection is refused.
vi.mock("../store/dashboards", () => ({ saveCheckpoint: vi.fn(), getCheckpoint: vi.fn() }));
vi.mock("../store/experiences", () => ({ getVersion: vi.fn(), putVersion: vi.fn() }));

import { artifactsToExperience } from "../experience/convert";
import { saveCheckpoint } from "../store/dashboards";
import { LEGACY_PROJECTION_BLOCKED, LegacyProjectionBlocked, writeCheckpoint } from "./experience";

describe("writeCheckpoint — the dual-write gate", () => {
  it("refuses (422, user-facing) an Experience the legacy columns cannot carry, and writes nothing", async () => {
    // A legacy row that kept a removed widget's node for its dependent converts forward (the
    // step is inlined), but the dependency has no node of its own to project back to.
    const fwd = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: {
        blueprintId: "d",
        title: "t",
        components: [
          {
            id: "c",
            type: "metric_card",
            position: { x: 0, y: 0, w: 4, h: 2 },
            priority: "P1",
            opaqueHandle: "OPQ_002",
            config: {},
          },
        ],
      },
      manifest: {
        nodes: [
          {
            id: "a",
            componentId: "a",
            componentType: "data_table",
            outputHandle: "OPQ_001",
            tool: "sales.top_products",
            params: {},
            dependsOn: [],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
          {
            id: "c",
            componentId: "c",
            componentType: "metric_card",
            outputHandle: "OPQ_002",
            tool: "sales.summary",
            params: { sku: "{{nodes.a.output.rows[0].sku}}" },
            dependsOn: ["a"],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
        ],
      },
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    expect(fwd.experience).toBeDefined();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = writeCheckpoint({
      dashboardId: "d",
      ownerId: "alice",
      kind: "visual",
      label: "edit",
      experience: fwd.experience!,
      fields: fwd.fields,
    });
    await expect(write).rejects.toBeInstanceOf(LegacyProjectionBlocked);
    await expect(write).rejects.toMatchObject({ status: 422, message: LEGACY_PROJECTION_BLOCKED });
    // The message is for the user; the finding (which names steps) is for the server log.
    expect(LEGACY_PROJECTION_BLOCKED).not.toMatch(/dependency|step|OPQ_/);
    expect(String(warn.mock.calls[0]?.[0])).toContain("dependency-not-projected");
    expect(saveCheckpoint).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
