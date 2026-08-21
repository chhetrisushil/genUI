import { messageOf } from "@genui/i18n";
import { type PublicLayoutSchema, type UIComponent, groupByView } from "@genui/shared";
import type { HydrationController } from "@genui/ui-sdk";
import { Box, Text } from "ink";
import { useEffect } from "react";
import { t } from "../i18n.js";
import { theme } from "../theme.js";
import { WidgetFrame } from "./WidgetFrame.js";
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: depend on the metric fields actually read (m.colUnit/m.singleColumn), not the freshly-computed `m` object which changes every render.
  useEffect(() => {
    onRects?.(computeRects(layout.components, m));
  }, [onRects, layout, m.colUnit, m.singleColumn]);

  if (layout.components.length === 0) {
    return (
      <Box paddingX={1} paddingY={1}>
        <Text color={theme.dim}>
          {t("No widgets — open chat (c) and ask the agent to add some.")}
        </Text>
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

  // A grid view: the classic band/column layout (or a single column on a narrow
  // terminal). Byte-identical to the previous whole-canvas rendering.
  const gridSection = (components: UIComponent[]): React.ReactElement => {
    if (m.singleColumn) {
      const width = Math.max(8, termCols - 2);
      return (
        <Box flexDirection="column">
          {components
            .slice()
            .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
            .map((c) => frame(c, width))}
        </Box>
      );
    }
    return (
      <Box flexDirection="column">
        {computeBands(components).map((band, bi) => {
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
  };

  // A non-grid view (form/wizard/doc/stack): components stacked full-width.
  const stackSection = (components: UIComponent[]): React.ReactElement => {
    const width = Math.max(8, termCols - 2);
    return <Box flexDirection="column">{components.map((c) => frame(c, width))}</Box>;
  };

  const groups = groupByView(layout);
  // Fast path — a plain dashboard (single implicit grid) renders exactly as before.
  if (groups.length === 1 && groups[0].view.kind === "grid") {
    return (
      <Box flexDirection="column" paddingX={1}>
        {gridSection(groups[0].components)}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" paddingX={1}>
      {groups.map((g) =>
        g.components.length === 0 ? null : (
          <Box key={g.view.id} flexDirection="column" marginBottom={1}>
            {g.view.title ? (
              <Text bold color={theme.text}>
                {messageOf(g.view.title)}
              </Text>
            ) : null}
            {g.view.kind === "grid" ? gridSection(g.components) : stackSection(g.components)}
          </Box>
        )
      )}
    </Box>
  );
}
