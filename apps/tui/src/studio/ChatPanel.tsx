import { localizeNeutral } from "@genui/shared";
import { Box, Text } from "ink";
import Spinner from "ink-spinner";
import TextInput from "ink-text-input";
import { useState } from "react";
import { t } from "../i18n.js";
import { theme } from "../theme.js";
import type { ChatEntry } from "./DashboardStore.js";

function authorColor(e: ChatEntry): string {
  if (e.author === "user") return theme.accent;
  if (e.author === "agent") return theme.text;
  if (e.kind === "error") return theme.critical;
  if (e.kind === "progress") return theme.accent;
  return theme.dim;
}

function prefix(e: ChatEntry): string {
  if (e.author === "user") return "› ";
  if (e.author === "agent") return "⟢ ";
  return "· ";
}

// The conversation panel: feed + refine input. Mirrors the web chat-panel:
// user prompts, agent summaries, system cards (discovery/repair), staged
// progress, and a widget-scoped context chip.
export function ChatPanel({
  entries,
  busy,
  active,
  contextTitle,
  maxRows,
  onSubmit,
}: {
  entries: ChatEntry[];
  busy: boolean;
  active: boolean;
  contextTitle: string | null;
  maxRows: number;
  onSubmit: (prompt: string) => void;
}): React.ReactElement {
  const [value, setValue] = useState("");
  const shown = entries.slice(-Math.max(3, maxRows));

  const submit = (v: string): void => {
    const p = v.trim();
    if (p.length === 0) return;
    onSubmit(p);
    setValue("");
  };

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={active ? theme.accent : theme.border}
      paddingX={1}
      width={38}
    >
      <Text bold color={theme.dim}>
        CHAT
      </Text>
      <Box flexDirection="column" flexGrow={1}>
        {shown.length === 0 ? (
          <Text color={theme.dim}>{t("Ask the agent to refine this dashboard…")}</Text>
        ) : (
          shown.map((e) => (
            <Box key={e.id}>
              {e.kind === "progress" ? (
                <Text color={theme.accent}>
                  <Spinner type="dots" />{" "}
                </Text>
              ) : (
                <Text color={authorColor(e)}>{prefix(e)}</Text>
              )}
              <Text color={authorColor(e)} wrap="truncate-end">
                {e.context ? `[${e.context}] ` : ""}
                {/* A neutral line (a viewer's reading, a repair card) is a catalogue string. */}
                {localizeNeutral(e.text, t)}
              </Text>
            </Box>
          ))
        )}
      </Box>
      {contextTitle ? <Text color={theme.accent}>✎ scoped: {contextTitle}</Text> : null}
      <Box>
        <Text color={active ? theme.accent : theme.dim}>{busy ? "… " : "» "}</Text>
        {active && !busy ? (
          <TextInput value={value} onChange={setValue} onSubmit={submit} placeholder="refine…" />
        ) : (
          <Text color={theme.dim}>{busy ? "working…" : "press c to chat"}</Text>
        )}
      </Box>
    </Box>
  );
}
