import { Box, Text } from "ink";
import type { Mode, Pane } from "../context.js";
import { theme } from "../theme.js";

// A one-line contextual hint bar at the bottom — the current keys for the active
// pane/mode, so the surface is discoverable without opening full help.
export function StatusLine({
  pane,
  mode,
  viewing,
}: {
  pane: Pane;
  mode: Mode;
  viewing: boolean;
}): React.ReactElement {
  let hint: string;
  if (pane === "chat") hint = "type + ⏎ send · Esc back to canvas";
  else if (pane === "history") hint = "↑↓ select · ⏎ preview · R restore · F fork · Esc latest";
  else if (viewing) hint = "viewing history — Esc back to latest";
  else if (mode === "edit")
    hint = "arrows move · ⇧arrows resize · x remove · p priority · e exit edit";
  else
    hint =
      "arrows/click focus · ⏎ refine · e edit · t time · h history · c chat · b dashboards · u user · q quit";

  return (
    <Box paddingX={1}>
      <Text color={theme.dim}>{hint}</Text>
    </Box>
  );
}
