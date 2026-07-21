import { Box, Text } from "ink";
import type { CanonicalDataShape } from "@genui/shared";
import { theme } from "../../theme.js";
import { bar, barsMax, fmtNum, pad } from "./shape-format.js";

type Bars = Extract<CanonicalDataShape, { type: "bars" }>;

export function BarsWidget({
  data,
  width,
  maxRows,
}: {
  data: Bars;
  width: number;
  maxRows: number;
}): React.ReactElement {
  const max = barsMax(data.bars.map((b) => b.value));
  const labelW = Math.min(14, Math.max(6, Math.floor(width * 0.3)));
  const unit = data.unit ? ` ${data.unit}` : "";
  // Reserve label + value columns; the rest is the bar.
  const barW = Math.max(4, width - labelW - 10);
  const shown = data.bars.slice(0, Math.max(1, maxRows));
  return (
    <Box flexDirection="column">
      {shown.map((b, i) => (
        <Box key={i}>
          <Text color={theme.dim}>{pad(b.label, labelW)} </Text>
          <Text color={theme.accent}>{bar(b.value, max, barW)}</Text>
          <Text color={theme.text}>
            {" "}
            {fmtNum(b.value)}
            {unit}
          </Text>
        </Box>
      ))}
      {data.bars.length > shown.length ? (
        <Text color={theme.dim}>… {data.bars.length - shown.length} more</Text>
      ) : null}
    </Box>
  );
}
