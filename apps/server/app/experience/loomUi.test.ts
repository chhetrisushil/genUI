import { BLUEPRINT_IR_VERSION } from "@loomwork/blueprint-runtime";
import { FRAMEWORK_KINDS, GRID_COLUMNS } from "@loomwork/ui-core";
import { EXPERIENCE_COMPOSED, mintVersionHash, seal } from "@loomwork/ui-core/log";
import { DEFAULT_MAX_CONCURRENT_CALLS, HYDRATION_PROJECTION_ID } from "@loomwork/ui-hydration";
import { checkPlannerConformance } from "@loomwork/ui-planner";
import { describe, expect, it } from "vitest";

// genUI installs loom and loom-ui from npm (@loomwork/*, @loomwork/ui-*), and loom-ui
// compiles to a loom whose IR version it pins. This is the guard that the loom and loom-ui
// versions the lockfile resolves were released together: a loom-ui that moved to a newer
// IR without its loom (or the reverse) fails HERE with a version, not later with a widget
// that will not mount.
describe("loom-ui is installed and consistent with the installed loom", () => {
  it("resolves every loom-ui package the server uses", () => {
    // loom-ui grows this list (U9 media, U8 chat/input): pin the kinds genUI renders, not the count.
    expect(FRAMEWORK_KINDS).toEqual(
      expect.arrayContaining([
        "TimeSeries",
        "BarChart",
        "Kpi",
        "Table",
        "StatusCard",
        "Note",
        "A2UIView",
        "SandboxView",
      ])
    );
    expect(GRID_COLUMNS).toBe(12);
    expect(EXPERIENCE_COMPOSED).toBe("EXPERIENCE_COMPOSED");
    expect(typeof seal).toBe("function");
    expect(typeof mintVersionHash).toBe("function");
    expect(HYDRATION_PROJECTION_ID).toBe("loom-ui.hydration");
    expect(DEFAULT_MAX_CONCURRENT_CALLS).toBe(32);
    expect(typeof checkPlannerConformance).toBe("function");
  });

  it("compiles to the Blueprint IR the installed loom exposes", () => {
    // Assert the IR is a well-formed semver at or beyond 2.4.0 (Layout.role ADR 0099, the `empty`
    // binding state ADR 0100, Layout.id ADR 0101) instead of a literal that every loom IR bump
    // would break.
    const [maj, min] = BLUEPRINT_IR_VERSION.split(".").map(Number) as [number, number];
    expect(BLUEPRINT_IR_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(maj === 2 && min >= 4).toBe(true);
  });
});
