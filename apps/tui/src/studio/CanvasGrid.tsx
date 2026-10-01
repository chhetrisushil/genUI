import { messageOf } from "@genui/i18n";
import type { ExperienceWire } from "@genui/shared";
import type { DashboardHydration } from "@genui/ui-sdk";
import { Box, Text } from "ink";
import { useEffect, useMemo } from "react";
import { t } from "../i18n.js";
import { theme } from "../theme.js";
import { WidgetFrame } from "./WidgetFrame.js";
import { type Cell, cellsOf, groupCells } from "./cells.js";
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
  wire: ExperienceWire;
  hydration: DashboardHydration;
  termCols: number;
  focusedId: string | null;
  refineContextId: string | null;
  /** Report widget rectangles (relative to canvas origin) for mouse hit-testing. */
  onRects?: (rects: Map<string, Rect>) => void;
}

// The canvas, read off the served Blueprint: each view is a group of cells laid out in the
// classic band/column grid (or one column on a narrow terminal). Subscribes to NOTHING reactive
// itself — each WidgetFrame owns its own hydration slice, so data updates never re-render the
// grid; only structure (the wire) or focus does, and memo() on WidgetFrame scopes a focus change
// to the two frames involved.
export function CanvasGrid({
  wire,
  hydration,
  termCols,
  focusedId,
  refineContextId,
  onRects,
}: CanvasGridProps): React.ReactElement {
  const m = gridMetrics(termCols);
  const cells = useMemo(() => cellsOf(wire.blueprint, wire.inventory), [wire]);
  const groups = useMemo(() => groupCells(cells), [cells]);
  // One untitled group is the plain dashboard: no heading rows, no gaps between groups.
  const plain = groups.length === 1 && groups[0]?.viewTitle === undefined;

  // Report deterministic widget rectangles so StudioScreen can map clicks. Each group sits below
  // the previous one: its heading row (if titled) and the one-row gap between groups.
  // biome-ignore lint/correctness/useExhaustiveDependencies: depend on the metric fields actually read (m.colUnit/m.singleColumn), not the freshly-computed `m` object which changes every render.
  useEffect(() => {
    const rects = new Map<string, Rect>();
    let y = 0;
    for (const g of groups) {
      if (!plain && g.viewTitle !== undefined) y += 1;
      let bottom = 0;
      for (const [id, r] of computeRects(g.cells, m)) {
        rects.set(id, { ...r, y: r.y + y });
        bottom = Math.max(bottom, r.y + r.h);
      }
      y += bottom + (plain ? 0 : 1);
    }
    onRects?.(rects);
  }, [onRects, groups, plain, m.colUnit, m.singleColumn]);

  if (cells.length === 0) {
    return (
      <Box paddingX={1} paddingY={1}>
        <Text color={theme.dim}>
          {t("No widgets — open chat (c) and ask the agent to add some.")}
        </Text>
      </Box>
    );
  }

  const frame = (c: Cell, width: number): React.ReactElement => (
    <WidgetFrame
      key={c.id}
      cell={c}
      hydration={hydration}
      width={width}
      height={widgetRows(c)}
      bodyRows={widgetBodyRows(c)}
      focused={c.id === focusedId}
      inChat={c.id === refineContextId}
    />
  );

  // The classic band/column layout (or a single column on a narrow terminal). A wizard's steps
  // arrive as x = 0, w = 12 cells, so they stack full width in order — a terminal has no paging.
  const section = (group: Cell[]): React.ReactElement => {
    if (m.singleColumn) {
      const width = Math.max(8, termCols - 2);
      return (
        <Box flexDirection="column">
          {group
            .slice()
            .sort((a, b) => a.y - b.y || a.x - b.x)
            .map((c) => frame(c, width))}
        </Box>
      );
    }
    return (
      <Box flexDirection="column">
        {computeBands(group).map((band, bi) => {
          const columns = bandColumns(band);
          return (
            <Box key={bi} flexDirection="row">
              {columns.map((col, ci) => {
                const colW = Math.max(...col.map((c) => spanWidth(c.w, m)));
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

  if (plain) {
    return (
      <Box flexDirection="column" paddingX={1}>
        {section(groups[0]?.cells ?? [])}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" paddingX={1}>
      {groups.map((g) => (
        <Box key={g.viewId ?? "_"} flexDirection="column" marginBottom={1}>
          {g.viewTitle ? (
            <Text bold color={theme.text}>
              {messageOf(g.viewTitle)}
            </Text>
          ) : null}
          {section(g.cells)}
        </Box>
      ))}
    </Box>
  );
}
