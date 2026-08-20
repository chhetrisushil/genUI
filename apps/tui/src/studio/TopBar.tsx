import type { TimeRange } from "@genui/shared";
import { Box, Text } from "ink";
import type { Mode, Pane } from "../context.js";
import { t } from "../i18n.js";
import { theme } from "../theme.js";
import { PRESETS, activePreset } from "./timerange.js";

export function timeRangeLabel(range: TimeRange | undefined): string {
  if (!range) return "—";
  if (range.preset) return range.preset;
  if (range.from && range.to) {
    return `${range.from.slice(0, 10)}→${range.to.slice(0, 10)}`;
  }
  return "custom";
}

/** A segmented time-range control: every preset shown, the active one highlighted.
 * 't' cycles to the next — the label reminds you. Mirrors the web picker. */
function TimeRangeBar({ range }: { range: TimeRange | undefined }): React.ReactElement {
  const active = activePreset(range);
  const custom = !active && Boolean(range?.from);
  return (
    <Box>
      <Text color={theme.dim}>🕒 </Text>
      {PRESETS.map((p, i) => (
        <Text key={p}>
          {i > 0 ? <Text color={theme.dim}> </Text> : null}
          <Text
            color={active === p ? theme.text : theme.dim}
            backgroundColor={active === p ? theme.accent : undefined}
            bold={active === p}
          >
            {active === p ? ` ${p} ` : p}
          </Text>
        </Text>
      ))}
      {custom ? <Text color={theme.warning}> {timeRangeLabel(range)}</Text> : null}
      <Text color={theme.dim}> (t)</Text>
    </Box>
  );
}

export function TopBar({
  title,
  mode,
  pane,
  range,
  viewingSeq,
  busy,
}: {
  title: string;
  mode: Mode;
  pane: Pane;
  range: TimeRange | undefined;
  viewingSeq: number | null;
  busy: boolean;
}): React.ReactElement {
  // Left-aligned with a flexible spacer, so on a narrow terminal the right-hand
  // pane hints clip first and the time-range control on the left stays visible.
  return (
    <Box borderStyle="round" borderColor={theme.border} paddingX={1}>
      <Text bold color={theme.text} wrap="truncate-end">
        {title || "GenUI"}
      </Text>
      <Text> </Text>
      <Text color={mode === "edit" ? theme.warning : theme.dim}>
        [{mode === "edit" ? t("EDIT") : t("preview")}]
      </Text>
      {viewingSeq != null ? (
        <Text color={theme.warning}> · {t("v{n}", { n: viewingSeq })}</Text>
      ) : null}
      {busy ? <Text color={theme.accent}> · {t("working…")}</Text> : null}
      <Text> </Text>
      <TimeRangeBar range={range} />
      <Box flexGrow={1} />
      <Text color={pane === "canvas" ? theme.accent : theme.dim}>{t("canvas")}</Text>
      <Text color={theme.dim}> · </Text>
      <Text color={pane === "chat" ? theme.accent : theme.dim}>{t("chat")}</Text>
      <Text color={theme.dim}> · </Text>
      <Text color={pane === "history" ? theme.accent : theme.dim}>{t("history")}</Text>
      <Text color={theme.dim}> {t("? help")}</Text>
    </Box>
  );
}
