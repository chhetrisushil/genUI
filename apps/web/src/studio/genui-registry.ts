import { type DomRegistry, type DomWidgetRenderer, litRegistry } from "@loom-ui/renderer-lit/dom";
import { RendererRegistry } from "@loom/blueprint-runtime";
import type { FrameContext } from "./frame-context.js";
import type { WidgetFrame } from "./widget-frame.js";
import "./widget-frame.js";

export { type FrameContext, emptyFrameContext, widgetFilterMap } from "./frame-context.js";

/** The `lu-*` element each kind's body is delegated to; a genUI kind draws its own body. */
const TAG_FOR_KIND: Readonly<Record<string, string | undefined>> = {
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

/** Every kind mounts INSIDE genUI's frame; the frame delegates the body to the lu-* element (or draws a form/controls body itself). */
function framed(kind: string, context: FrameContext): DomWidgetRenderer {
  return (host, props) => {
    const frame = document.createElement("widget-frame") as WidgetFrame;
    frame.widget = props.widget;
    frame.value = props.value;
    frame.status = props.status;
    frame.tag = TAG_FOR_KIND[kind];
    frame.frame = context;
    frame.onAction = props.onAction;
    host.appendChild(frame);
    return {
      update: (value, status) => {
        frame.value = value;
        frame.status = status;
      },
      patch: (widget) => {
        frame.widget = widget;
      },
      dispose: () => frame.remove(),
    };
  };
}

export function genuiRegistry(context: FrameContext): DomRegistry {
  const reg = new RendererRegistry<DomWidgetRenderer>();
  for (const kind of Object.keys(TAG_FOR_KIND)) reg.register(kind, framed(kind, context));
  return reg;
}

/** loom-ui's registry with genUI's frame on top: `other` wins on conflicts. */
export function dashboardRegistry(context: FrameContext): DomRegistry {
  return litRegistry.merge(genuiRegistry(context));
}
