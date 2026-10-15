// @genui/client — the browser-safe client pieces the web app and the TUI share: the HTTP client,
// the signal primitive, the loom-ui hydration facade over `/api/hydrate`, and the display
// projection. No UI element lives here except the locale picker, which has its own subpath
// (`@genui/client/locale-picker`) so a surface that only wants the client never pulls Lit.
export {
  GenUIClient,
  ApiError,
  isInvalidCredentials,
  WriteTimeoutError,
  DEFAULT_WRITE_TIMEOUT_MS,
} from "./GenUIClient.js";
export { signInWithPassword, type SignInOutcome } from "./signIn.js";
export { createSignal, type Signal } from "./signals.js";
export {
  createDashboardHydration,
  handleOfWidget,
  type DashboardHydration,
} from "./dashboardHydration.js";
export { projectValue } from "./projectValue.js";
export { DashboardStore, type ChatEntry, type AgentPanel } from "./DashboardStore.js";
