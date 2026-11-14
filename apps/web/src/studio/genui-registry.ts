import { RendererRegistry } from "@loomwork/blueprint-runtime";
import {
  type DomRegistry,
  type DomWidgetRenderer,
  litRegistry,
} from "@loomwork/ui-renderer-lit/dom";
import type { FrameContext } from "./frame-context.js";
import { TAG_FOR_KIND } from "./kind-tags.js";
import type { WidgetFrame } from "./widget-frame.js";
import "./widget-frame.js";

export { type FrameContext, emptyFrameContext, widgetFilterMap } from "./frame-context.js";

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
