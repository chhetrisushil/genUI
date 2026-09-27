import { messageOf } from "@genui/i18n";
import type { CanonicalDataShape, UIComponent } from "@genui/shared";
import { hydrationErrorFor } from "@genui/shared";
import type { HydrationController, HydrationState } from "@genui/ui-sdk";
import { Box, Text } from "ink";
import Spinner from "ink-spinner";
import { memo, useEffect } from "react";
import { useHydrationState } from "../hooks/useHydrationState.js";
import { t } from "../i18n.js";
import { theme } from "../theme.js";
import { BarsWidget } from "./widgets/BarsWidget.js";
import { MetricWidget } from "./widgets/MetricWidget.js";
import { StatusWidget } from "./widgets/StatusWidget.js";
import { TableWidget } from "./widgets/TableWidget.js";
import { TimeseriesWidget } from "./widgets/TimeseriesWidget.js";

export interface WidgetFrameProps {
  component: UIComponent;
  hydration: HydrationController;
  width: number;
  /** Fixed on-screen height (rows) so the grid aligns and clicks map to widgets. */
  height: number;
  /** Inner content rows available for the body (excludes the title bar). */
  bodyRows: number;
  focused: boolean;
  inChat: boolean;
}

// The widget chrome: bordered box, title bar with PRIMARY / REPAIRED / IN CHAT
// tags, and the body dispatched by data shape. Crucially, this component owns its
// OWN hydration subscription (useHydrationState) and its OWN request — so a
// handle resolving re-renders only this frame. memo() keeps a layout change to
// one widget from re-rendering the others.
function WidgetFrameImpl({
  component,
  hydration,
  width,
  height,
  bodyRows,
  focused,
  inChat,
}: WidgetFrameProps): React.ReactElement {
  const handle = component.opaqueHandle;
  // Always subscribe (Rules of Hooks). A component with no opaque handle uses ""
  // as the key, which the projection reports as a stable IDLE slice that never
  // fires — so handle-less widgets simply render their idle state, harmlessly.
  const state: HydrationState = useHydrationState(hydration, handle ?? "");

  // Request hydration whenever this widget's slice is idle — on first mount and
  // again after any invalidateAll (time-range change, refine, reload, restore),
  // which resets handles to idle. Keying on state.status means the re-request is
  // driven reactively by the projection, so re-hydration "just works" without the
  // grid re-subscribing. The terminal shows the whole canvas at once (no scroll
  // viewport), so a P2/lazy widget is always on-screen — mark it visible so it
  // hydrates too, the TUI stand-in for the web's IntersectionObserver.
  useEffect(() => {
    if (!handle || state.status !== "idle") return;
    hydration.request(component.id, handle, component.priority);
    if (component.priority === "P2") hydration.markVisible(handle);
  }, [state.status, handle, hydration, component.id, component.priority]);

  const innerWidth = Math.max(4, width - 2); // borders
  const borderColor = focused ? theme.accent : theme.border;

  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      overflow="hidden"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
    >
      <Box>
        {component.role === "what" ? (
          <Text color={theme.accent} bold>
            ◆{" "}
          </Text>
        ) : null}
        <Text bold={focused} color={focused ? theme.accent : theme.dim} wrap="truncate-end">
          {messageOf(component.title ?? component.id)}
        </Text>
        {state.status === "ready" && state.repaired ? (
          <Text color={theme.warning}> ~repaired</Text>
        ) : null}
        {inChat ? <Text color={theme.accent}> ✎chat</Text> : null}
      </Box>
      <Box marginTop={0}>
        {component.opaqueHandle === undefined ? (
          // Static content widget (no handle): render its inline text.
          <Text color={theme.text} wrap="wrap">
            {typeof component.config?.text === "string" ? component.config.text : ""}
          </Text>
        ) : (
          renderBody(state, innerWidth, bodyRows, focused)
        )}
      </Box>
    </Box>
  );
}

function renderBody(
  state: HydrationState,
  width: number,
  bodyRows: number,
  focused: boolean
): React.ReactElement {
  if (state.status === "idle" || state.status === "loading") {
    return (
      <Text color={theme.dim}>
        <Spinner type="dots" /> {state.status === "idle" ? "queued…" : "loading…"}
      </Text>
    );
  }
  if (state.status === "empty") {
    return <Text color={theme.dim}>○ {t("no data")}</Text>;
  }
  if (state.status === "error") {
    return (
      <Text color={theme.critical} wrap="truncate-end">
        {/* By the server's public code, in the reader's language; never an opaque handle. */}⚠{" "}
        {hydrationErrorFor(state, t)}
      </Text>
    );
  }
  return renderShapeBody(state.data, width, bodyRows, focused);
}

function renderShapeBody(
  data: CanonicalDataShape,
  width: number,
  bodyRows: number,
  focused: boolean
): React.ReactElement {
  const maxRows = Math.max(1, bodyRows);
  switch (data.type) {
    case "metric":
      return <MetricWidget data={data} />;
    case "status":
      return <StatusWidget data={data} width={width} />;
    case "bars":
      return <BarsWidget data={data} width={width} maxRows={maxRows} />;
    case "timeseries":
      return <TimeseriesWidget data={data} width={width} maxRows={maxRows} />;
    case "table":
      return <TableWidget data={data} width={width} maxRows={maxRows} focused={focused} />;
  }
}

export const WidgetFrame = memo(WidgetFrameImpl);
