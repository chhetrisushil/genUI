import { messageOf } from "@genui/i18n";
import { hydrationErrorFor } from "@genui/shared";
import { type DashboardHydration, projectValue } from "@genui/ui-sdk";
import type { HandleSlice } from "@loom-ui/hydration/client";
import { terminalRegistry } from "@loom-ui/renderer-terminal";
import { Box, Text } from "ink";
import Spinner from "ink-spinner";
import { memo, useEffect } from "react";
import { useHandleSlice } from "../hooks/useHandleSlice.js";
import { t } from "../i18n.js";
import { theme } from "../theme.js";
import type { Cell } from "./cells.js";

export interface WidgetFrameProps {
  cell: Cell;
  hydration: DashboardHydration;
  width: number;
  /** Fixed on-screen height (rows) so the grid aligns and clicks map to widgets. */
  height: number;
  /** Inner content rows available for the body (excludes the title bar). */
  bodyRows: number;
  focused: boolean;
  inChat: boolean;
}

// One registry for the process: `terminalRegistry()` builds a NEW one per call, and the frame
// reads it on every render.
const registry = terminalRegistry();

/**
 * The widget's body, as loom-ui's terminal renderer prints it. The renderer leads with the
 * widget's title (`Title: value`, or `Title:` over its rows); the frame already draws the title
 * in its bar, so that lead is dropped rather than printed twice.
 *
 * TODO(loom-ui gap G13): the terminal renderers have no option to omit the title lead, so it is
 * stripped here by matching what they print. Delete this once they take one.
 */
export function bodyLinesOf(cell: Cell, value: unknown): string[] {
  const w = cell.widget;
  // A form or control panel is a genUI kind: loom-ui has no renderer for it, so its field labels
  // (and any text it carries) are what a terminal can say.
  if (w.kind === "GenuiForm" || w.kind === "GenuiControls") return fieldLines(w.props);
  const render = registry.get(w.kind);
  if (render === undefined) return ["[no renderer]"];
  const projected = projectValue(value, w.props);
  const lines = render(w, projected).split("\n");
  // `Note` leads with the title only when it has one; every other kind falls back to its kind.
  // The lead is built exactly as the renderer builds it (template coercion of the same field), so
  // whatever it printed for an odd title is what is matched, and dropped, here.
  const name = w.kind === "Note" ? w.title : (w.title ?? w.kind);
  if (name === undefined) return lines;
  const lead = `${name}:`;
  const first = lines[0] ?? "";
  if (first === lead) {
    // The renderer's rows under a bare `Title:` line are indented four spaces; only those are
    // dedented. A single-line body (a Note's text, say) keeps whatever indentation it has.
    lines.shift();
    return lines.map((l) => (l.startsWith("    ") ? l.slice(4) : l));
  }
  if (first.startsWith(`${lead} `)) lines[0] = first.slice(lead.length + 1);
  else if (w.kind === "Kpi") {
    // A Kpi's label follows its title in parentheses (`Title (Label): 7`): keep it as `Label: 7`.
    const label = (projected as { label?: unknown } | null | undefined)?.label;
    const labelled = typeof label === "string" && label !== "" ? `${name} (${label}): ` : undefined;
    if (labelled !== undefined && first.startsWith(labelled))
      lines[0] = `${label}: ${first.slice(labelled.length)}`;
  }
  return lines;
}

interface Field {
  label?: unknown;
}
function fieldLines(props: Readonly<Record<string, unknown>>): string[] {
  const lines: string[] = [];
  if (typeof props.text === "string" && props.text !== "") lines.push(props.text);
  const spec = (props.form ?? props.controls) as { fields?: Field[] } | undefined;
  for (const f of spec?.fields ?? []) {
    if (f.label === undefined || f.label === null) continue;
    const label = messageOf(f.label as Parameters<typeof messageOf>[0]);
    if (label !== "") lines.push(`· ${label}`);
  }
  return lines;
}

// The widget chrome: bordered box, title bar with ◆ / ~repaired / ✎chat tags, and the body from
// loom-ui. The frame owns its OWN hydration slice (useHandleSlice), so a handle resolving
// re-renders only this frame; memo() keeps a change to one cell from re-rendering the others.
function WidgetFrameImpl({
  cell,
  hydration,
  width,
  height,
  bodyRows,
  focused,
  inChat,
}: WidgetFrameProps): React.ReactElement {
  const handle = cell.handle;
  const slice = useHandleSlice(hydration.store, handle);
  const status = slice.status;

  // The terminal shows the whole canvas at once (no scroll viewport), so a P2/lazy widget is
  // always on screen: report it visible so it hydrates, the stand-in for the web's observer.
  // Leaving the screen (an unmount) is reported too, so the facade stops re-asking it.
  useEffect(() => {
    if (handle === undefined) return;
    hydration.markVisible(cell.id);
    return () => hydration.markHidden(cell.id);
  }, [hydration, cell.id, handle]);

  const borderColor = focused ? theme.accent : theme.border;
  const repaired = status?.state === "ready" && status.finding?.code === "repaired";
  const role = cell.widget.props.role;

  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      overflow="hidden"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
    >
      <Box>
        {role === "what" ? (
          <Text color={theme.accent} bold>
            ◆{" "}
          </Text>
        ) : null}
        <Text bold={focused} color={focused ? theme.accent : theme.dim} wrap="truncate-end">
          {messageOf(cell.widget.title ?? cell.id)}
        </Text>
        {repaired ? <Text color={theme.warning}> ~repaired</Text> : null}
        {inChat ? <Text color={theme.accent}> ✎chat</Text> : null}
      </Box>
      <Box marginTop={0} flexDirection="column">
        {handle === undefined ? (
          // Static widget (no handle): nothing to wait for.
          <Lines lines={bodyLinesOf(cell, undefined)} rows={bodyRows} />
        ) : (
          renderBody(cell, slice, bodyRows)
        )}
      </Box>
    </Box>
  );
}

function Lines({ lines, rows }: { lines: string[]; rows: number }): React.ReactElement {
  return (
    <>
      {lines.slice(0, Math.max(1, rows)).map((l, i) => (
        <Text key={i} color={theme.text} wrap="truncate-end">
          {l}
        </Text>
      ))}
    </>
  );
}

function renderBody(cell: Cell, slice: HandleSlice, bodyRows: number): React.ReactElement {
  const status = slice.status;
  if (status === undefined || status.state === "pending") {
    return (
      <Text color={theme.dim}>
        <Spinner type="dots" /> {status === undefined ? "queued…" : "loading…"}
      </Text>
    );
  }
  // No upstream rows (Decision 18, gap G5): a no-data widget, never the error row.
  if (status.state === "empty") return <Text color={theme.dim}>○ {t("no data")}</Text>;
  if (status.state === "error") {
    return (
      <Text color={theme.critical} wrap="truncate-end">
        {/* By the server's public code, in the reader's language; never an opaque handle. */}⚠{" "}
        {hydrationErrorFor(
          {
            ...(status.finding?.code !== undefined && { errorCode: status.finding.code }),
            ...(status.finding?.message !== undefined && { error: status.finding.message }),
          },
          t
        )}
      </Text>
    );
  }
  return <Lines lines={bodyLinesOf(cell, slice.value)} rows={bodyRows} />;
}

export const WidgetFrame = memo(WidgetFrameImpl);
