import { type CanonicalDataShape, columnLabel } from "@genui/shared";
import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import { theme } from "../../theme.js";
import { cellText, fitColumns, pad } from "./shape-format.js";

type Table = Extract<CanonicalDataShape, { type: "table" }>;

export function TableWidget({
  data,
  width,
  maxRows,
  focused,
}: {
  data: Table;
  width: number;
  maxRows: number;
  focused: boolean;
}): React.ReactElement {
  const [offset, setOffset] = useState(0);
  const visible = Math.max(1, maxRows - 1); // one row for the header
  const total = data.rows.length;
  const maxOffset = Math.max(0, total - visible);

  // Clamp when data shrinks (e.g. after a refine).
  useEffect(() => {
    if (offset > maxOffset) setOffset(maxOffset);
  }, [maxOffset, offset]);

  // Scroll keys are live only while this widget is focused. Deliberately j/k and
  // PgUp/PgDn only — arrows are reserved for canvas focus-nav / edit-move, so a
  // focused table never fights the grid for arrow keys.
  useInput(
    (input, key) => {
      if (input === "j") setOffset((o) => Math.min(maxOffset, o + 1));
      else if (input === "k") setOffset((o) => Math.max(0, o - 1));
      else if (key.pageDown) setOffset((o) => Math.min(maxOffset, o + visible));
      else if (key.pageUp) setOffset((o) => Math.max(0, o - visible));
    },
    { isActive: focused && total > visible }
  );

  const headings = data.columns.map(columnLabel);
  const widths = fitColumns(headings, data.rows, width);
  const rowText = (cells: (string | number | null)[]): string =>
    cells.map((c, i) => pad(cellText(c), widths[i] ?? 0)).join(" │ ");
  const rows = data.rows.slice(offset, offset + visible);

  return (
    <Box flexDirection="column">
      <Text color={theme.dim} bold>
        {headings.map((c, i) => pad(c, widths[i] ?? 0)).join(" │ ")}
      </Text>
      {rows.map((r, i) => (
        <Text key={offset + i} color={theme.text} wrap="truncate-end">
          {rowText(r)}
        </Text>
      ))}
      {total > visible ? (
        <Text color={theme.dim}>
          rows {offset + 1}–{Math.min(total, offset + visible)} of {total}
          {focused ? "  (j/k to scroll)" : ""}
        </Text>
      ) : null}
    </Box>
  );
}
