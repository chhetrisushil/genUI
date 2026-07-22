import type { CanonicalDataShape } from "@genui/shared";
import { Box, Text } from "ink";
import { theme } from "../../theme.js";
import { fmtNum } from "./shape-format.js";

type Metric = Extract<CanonicalDataShape, { type: "metric" }>;

export function MetricWidget({ data }: { data: Metric }): React.ReactElement {
  const delta = data.deltaPct;
  const up = (delta ?? 0) >= 0;
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold color={theme.text}>
          {fmtNum(data.value)}
        </Text>
        {data.unit ? <Text color={theme.dim}> {data.unit}</Text> : null}
      </Box>
      <Box>
        {delta != null ? (
          <Text color={up ? theme.ok : theme.critical}>
            {up ? "▲" : "▼"} {Math.abs(delta)}%
          </Text>
        ) : null}
        {data.label ? (
          <Text color={theme.dim}>
            {delta != null ? "  " : ""}
            {data.label}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}
