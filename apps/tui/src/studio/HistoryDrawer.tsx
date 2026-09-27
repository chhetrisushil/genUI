import type { CheckpointDetail, CheckpointKind } from "@genui/shared";
import { localizeNeutral } from "@genui/shared";
import { Box, Text } from "ink";
import { t } from "../i18n.js";
import { theme } from "../theme.js";

const KIND_ICON: Record<CheckpointKind, string> = {
  generate: "✦",
  prompt: "✎",
  visual: "▦",
  repair: "🔧",
  fork: "⑂",
  restore: "↺",
  remap: "⇄",
  publish: "🚀",
  variant: "🧪",
};

// The version-history rail: one row per checkpoint, sized/iconed by kind. The
// selected index highlights while browsing; Enter previews it (read-only).
export function HistoryDrawer({
  checkpoints,
  selected,
  viewingId,
  active,
  canEdit = false,
}: {
  checkpoints: CheckpointDetail[];
  selected: number;
  viewingId: string | null;
  active: boolean;
  /** Restore and fork are offered only with edit rights. */
  canEdit?: boolean;
}): React.ReactElement {
  const head = checkpoints[checkpoints.length - 1];
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={active ? theme.accent : theme.border}
      paddingX={1}
      width={30}
    >
      <Text bold color={theme.dim}>
        HISTORY · {checkpoints.length}
      </Text>
      {checkpoints.length === 0 ? (
        <Text color={theme.dim}>no checkpoints yet</Text>
      ) : (
        checkpoints
          .slice()
          .reverse()
          .map((c, ri) => {
            const idx = checkpoints.length - 1 - ri;
            const isSel = active && idx === selected;
            const isViewing = viewingId === c.id;
            const isHead = head?.id === c.id;
            const color = isViewing ? theme.warning : isSel ? theme.accent : theme.dim;
            return (
              <Text key={c.id} color={color} wrap="truncate-end">
                {isSel ? "▶ " : "  "}
                {KIND_ICON[c.kind] ?? "•"} v{c.seq}
                {isHead ? "·head" : ""} {localizeNeutral(c.label, t)}
              </Text>
            );
          })
      )}
      {active ? (
        <Text color={theme.dim}>
          {canEdit ? t("↑↓ select · ⏎ preview · R restore · F fork") : t("↑↓ select · ⏎ preview")}
        </Text>
      ) : null}
    </Box>
  );
}
