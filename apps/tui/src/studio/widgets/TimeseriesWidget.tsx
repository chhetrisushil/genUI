import type { CanonicalDataShape } from "@genui/shared";
import { Box, Text } from "ink";
import { theme } from "../../theme.js";
import { fmtNum, pad, sparkline } from "./shape-format.js";

type Timeseries = Extract<CanonicalDataShape, { type: "timeseries" }>;

export function TimeseriesWidget({
  data,
  width,
  maxRows,
}: {
  data: Timeseries;
  width: number;
  maxRows: number;
}): React.ReactElement {
  const labelW = Math.min(14, Math.max(6, Math.floor(width * 0.28)));
  // Bar/spark width = remaining space after label + last-value column.
  const sparkW = Math.max(6, width - labelW - 12);
  const shown = data.series.slice(0, Math.max(1, maxRows));
  return (
    <Box flexDirection="column">
      {shown.map((s, i) => {
        const values = s.points.map((p) => p.value);
        const last = values.length > 0 ? values[values.length - 1]! : 0;
        const unit = s.unit ? ` ${s.unit}` : "";
        const spark = sparkline(sample(values, sparkW));
        const secondary = s.axis === "right";
        return (
          <Box key={i}>
            <Text color={theme.dim}>{pad(s.label, labelW)} </Text>
            <Text color={secondary ? theme.dim : theme.series[i % theme.series.length]}>
              {spark}
            </Text>
            <Text color={theme.text}>
              {" "}
              {fmtNum(last)}
              {unit}
            </Text>
          </Box>
        );
      })}
      {data.series.length > shown.length ? (
        <Text color={theme.dim}>… {data.series.length - shown.length} more series</Text>
      ) : null}
    </Box>
  );
}

/** Downsample values to at most `n` points (nearest-bucket) so the sparkline fits. */
function sample(values: number[], n: number): number[] {
  if (values.length <= n || n <= 0) return values;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push(values[Math.floor((i / (n - 1)) * (values.length - 1))]!);
  }
  return out;
}
