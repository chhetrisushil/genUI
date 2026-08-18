/**
 * The tool-watch scan step's id, which is also the toolId the K2 ring authorizes
 * it under — loom resolves a step's effect as `toolId ?? id`, so a `handler$` step
 * that declares no toolId is still gated, under its own id.
 *
 * Split from `flow.ts` so the grant table and the effect-class map can name it
 * without importing the flow module (which would pull the whole flow into an
 * import closure that is used to derive what OTHER flows reach).
 */
export const SCAN_TOOLS_STEP_ID = "scan-tools";
