import { FRAMEWORK_KINDS, GRID_COLUMNS } from "@loom-ui/core";
import { EXPERIENCE_COMPOSED, mintVersionHash, seal } from "@loom-ui/core/log";
import { DEFAULT_MAX_CONCURRENT_CALLS, HYDRATION_PROJECTION_ID } from "@loom-ui/hydration";
import { checkPlannerConformance } from "@loom-ui/planner";
import { BLUEPRINT_IR_VERSION } from "@loom/blueprint-runtime";
import { describe, expect, it } from "vitest";

// The workspace resolves loom-ui through pnpm.overrides (link:../loom-ui/packages/*), and
// loom-ui compiles to a loom whose IR version it pins. This is the guard that the three
// siblings genUI links are the three that were tested together: a loom-ui that moved to
// a newer IR, or a loom whose dist is stale, fails HERE with a version, not later with a
// widget that will not mount.
describe("loom-ui is linked and consistent with the linked loom", () => {
  it("resolves every loom-ui package the server uses", () => {
    expect(FRAMEWORK_KINDS).toHaveLength(8);
    expect(GRID_COLUMNS).toBe(12);
    expect(EXPERIENCE_COMPOSED).toBe("EXPERIENCE_COMPOSED");
    expect(typeof seal).toBe("function");
    expect(typeof mintVersionHash).toBe("function");
    expect(HYDRATION_PROJECTION_ID).toBe("loom-ui.hydration");
    expect(DEFAULT_MAX_CONCURRENT_CALLS).toBe(32);
    expect(typeof checkPlannerConformance).toBe("function");
  });

  it("compiles to the Blueprint IR the linked loom exposes", () => {
    // loom-ui 544565f targets IR 2.1.0 (placement + section titles, loom ADR 0098).
    expect(BLUEPRINT_IR_VERSION).toBe("2.1.0");
  });
});
