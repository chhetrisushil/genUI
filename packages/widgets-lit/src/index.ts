import "./gx-timeseries.js";
import "./gx-bar-chart.js";
import "./gx-metric-card.js";
import "./gx-data-table.js";
import "./gx-status-card.js";
import "./gx-time-range-picker.js";
import "./gx-a2ui-view.js";
import "./gx-sandbox.js";
import "./gx-locale-picker.js";

export { GxTimeseries } from "./gx-timeseries.js";
export { GxBarChart } from "./gx-bar-chart.js";
export { GxMetricCard } from "./gx-metric-card.js";
export { GxDataTable } from "./gx-data-table.js";
export { GxStatusCard } from "./gx-status-card.js";
export { GxTimeRangePicker } from "./gx-time-range-picker.js";
export { GxA2UIView } from "./gx-a2ui-view.js";
export { GxSandbox } from "./gx-sandbox.js";
export { GxLocalePicker } from "./gx-locale-picker.js";
export * from "./charts/svg.js";
export { showTooltip, hideTooltip, type ShowTooltipOptions } from "./tooltip.js";

// The client renderer registry (open, runtime-extensible) — the client analogue
// of the server's widget catalogue. Built-ins are seeded at load.
export {
  TAG_FOR_TYPE,
  registerRenderer,
  unregisterRenderer,
  rendererTag,
  knownRendererTypes,
} from "./renderer-registry.js";

export {
  describeShape,
  emptyStateText,
  errorStateText,
  loadingStateText,
} from "./a11y.js";
export { type RtlBehavior, RTL_BEHAVIOR, dirFor, isRtl, rtlBehaviorOf } from "./rtl.js";
