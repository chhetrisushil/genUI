import type { ComponentType } from "@genui/shared";
import "./gx-timeseries.js";
import "./gx-bar-chart.js";
import "./gx-metric-card.js";
import "./gx-data-table.js";
import "./gx-status-card.js";
import "./gx-time-range-picker.js";

export { GxTimeseries } from "./gx-timeseries.js";
export { GxBarChart } from "./gx-bar-chart.js";
export { GxMetricCard } from "./gx-metric-card.js";
export { GxDataTable } from "./gx-data-table.js";
export { GxStatusCard } from "./gx-status-card.js";
export { GxTimeRangePicker } from "./gx-time-range-picker.js";
export * from "./charts/svg.js";
export { showTooltip, hideTooltip, type ShowTooltipOptions } from "./tooltip.js";

/** Widget registry: schema component type → custom element tag. */
export const TAG_FOR_TYPE: Record<ComponentType, string> = {
  timeseries_chart: "gx-timeseries",
  bar_chart: "gx-bar-chart",
  metric_card: "gx-metric-card",
  data_table: "gx-data-table",
  status_card: "gx-status-card",
};
