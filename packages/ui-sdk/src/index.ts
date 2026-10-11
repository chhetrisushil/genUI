// Transitional: the shared client pieces moved to @genui/client (6.3 C1). This package keeps the
// legacy DashboardStore + HydrationController for the TUI until C2 deletes it.
export {
  GenUIClient,
  ApiError,
  WriteTimeoutError,
  DEFAULT_WRITE_TIMEOUT_MS,
  createSignal,
  type Signal,
  createDashboardHydration,
  handleOfWidget,
  type DashboardHydration,
  projectValue,
} from "@genui/client";
export {
  BATCH_WINDOW_MS,
  HydrationController,
  type HydrateTransport,
  type HydrationState,
} from "./HydrationController.js";
export {
  DashboardStore,
  applyOpsLocally,
  type ChatEntry,
  type AgentPanel,
} from "./DashboardStore.js";
export { HydrationProjection, type ReadableHydration } from "./hydrationProjection.js";
