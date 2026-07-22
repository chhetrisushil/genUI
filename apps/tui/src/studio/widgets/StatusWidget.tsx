import type { CanonicalDataShape } from "@genui/shared";
import { Box, Text } from "ink";
import { levelColor, theme } from "../../theme.js";

type Status = Extract<CanonicalDataShape, { type: "status" }>;

const ICON: Record<Status["level"], string> = { ok: "✔", warning: "⚠", critical: "✖" };

export function StatusWidget({
  data,
  width,
}: {
  data: Status;
  width: number;
}): React.ReactElement {
  const color = levelColor(data.level);
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={color} bold>
          {ICON[data.level]} {data.headline}
        </Text>
      </Box>
      {data.detail ? (
        <Text color={theme.dim} wrap="truncate-end">
          {data.detail.slice(0, Math.max(0, width * 2))}
        </Text>
      ) : null}
    </Box>
  );
}
