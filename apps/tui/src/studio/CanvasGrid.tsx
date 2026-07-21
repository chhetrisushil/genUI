import { useEffect } from "react";
import { Box, Text } from "ink";
import type { PublicLayoutSchema, UIComponent } from "@genui/shared";
import type { HydrationController } from "@genui/ui-sdk";
import { theme } from "../theme.js";
import {
  type Rect,
  bandColumns,
  computeBands,
  computeRects,
  gridMetrics,
  spanWidth,
  widgetBodyRows,
  widgetRows,
} from "./grid.js";
import { WidgetFrame } from "./WidgetFrame.js";

export interface CanvasGridProps {
  layout: PublicLayoutSchema;
  hydration: HydrationController;
  termCols: number;
  focusedId: string | null;
  refineContextId: string | null;
  /** Report widget rectangles (relative to canvas origin) for mouse hit-testing. */
  onRects?: (rects: Map<string, Rect>) => void;
}

// The schema-driven canvas. Subscribes to NOTHING reactive itself — the parent
// passes the plain layout, and each WidgetFrame owns its own hydration slice. So
// data updates never re-render the grid; only structure (layout) or focus does,
// and memo() on WidgetFrame keeps focus changes scoped to the two frames involved.
export function CanvasGrid({
  layout,
  hydration,
  termCols,
  focusedId,
  refineContextId,
  onRects,
}: CanvasGridProps): React.ReactElement {
  const m = gridMetrics(termCols);

  // Report deterministic widget rectangles so StudioScreen can map clicks.
  useEffect(() => {
    onRects?.(computeRects(layout.components, m));
  }, [onRects, layout, m.colUnit, m.singleColumn]);

  if (layout.components.length === 0) {
    return (
      <Box paddingX={1} paddingY={1}>
        <Text color={theme.dim}>No widgets — open chat (c) and ask the agent to add some.</Text>
      </Box>
    );
  }

  const frame = (c: UIComponent, width: number): React.ReactElement => (
    <WidgetFrame
      key={c.id}
      component={c}
      hydration={hydration}
      width={width}
      height={widgetRows(c)}
      bodyRows={widgetBodyRows(c)}
      focused={c.id === focusedId}
      inChat={c.id === refineContextId}
    />
  );

  if (m.singleColumn) {
    const width = Math.max(8, termCols - 2);
    return (
      <Box flexDirection="column" paddingX={1}>
        {layout.components
          .slice()
          .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
          .map((c) => frame(c, width))}
      </Box>
    );
  }

  const bands = computeBands(layout.components);
  return (
    <Box flexDirection="column" paddingX={1}>
      {bands.map((band, bi) => {
        const columns = bandColumns(band);
        return (
          <Box key={bi} flexDirection="row">
            {columns.map((col, ci) => {
              const colW = Math.max(...col.map((c) => spanWidth(c.position.w, m)));
              return (
                <Box
                  key={ci}
                  flexDirection="column"
                  marginRight={ci < columns.length - 1 ? m.gap : 0}
                >
                  {col.map((c) => frame(c, colW))}
                </Box>
              );
            })}
          </Box>
        );
      })}
    </Box>
  );
}
