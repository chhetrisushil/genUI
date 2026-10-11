// Side-effect free on purpose: register-elements.test.ts imports this WITHOUT anything that defines elements.
/** The `lu-*` element each kind's body is delegated to; a genUI kind draws its own body. */
export const TAG_FOR_KIND: Readonly<Record<string, string | undefined>> = {
  TimeSeries: "lu-timeseries",
  BarChart: "lu-bar-chart",
  Kpi: "lu-kpi",
  Table: "lu-table",
  StatusCard: "lu-status-card",
  Note: "lu-note",
  A2UIView: "lu-a2ui-widget",
  SandboxView: "lu-sandbox-widget",
  GenuiForm: undefined,
  GenuiControls: undefined,
};
