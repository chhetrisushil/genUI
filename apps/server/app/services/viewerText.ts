import { msg } from "@genui/i18n";
import type { ChatMessage, CheckpointKind } from "@genui/shared";

// ── What a checkpoint label, a chat line or a live event may say (user ruling) ─────────────
// Provider details — tool names, arguments, schema pins, scripts — never reach a viewer, and
// the words written beside a dashboard are read by its viewers too: a checkpoint label, a chat
// message, a live SSE frame, a notification. So those carry NO tool name for anyone (the owner
// and editors keep the detail in the developer view), and the generate prompt — the owner's
// own words — only for the owner and editors: a viewer sees "Generated dashboard".
//
// New writes store the neutral text and keep the editor-only detail beside it (the checkpoint's
// `editor_label`, a chat message's `editorText`); rows written before the ruling are redacted
// on the way out, by the shapes those writers used.

export const GENERATED_LABEL = msg("Generated dashboard");
export const REMAP_LABEL = msg("Repointed a widget's data source");
export const REPAIR_LABEL = msg("Auto-repaired a data mapping");
export const REPAIR_CHAT = msg(
  "🔧 A backend data source changed shape — I repaired the mapping automatically."
);

/** The pre-ruling labels that named a tool: `Repointed "<title>" to <tool>` and the repair's. */
const LEGACY_REMAP = /^Repointed ".*" to \S+$/s;
const LEGACY_REPAIR = /^Auto-repaired data mapping \(.*\)$/s;

/** A stored chat message: the wire message plus the editor-only detail behind its text. */
export type StoredChatMessage = ChatMessage & { editorText?: string };

/** A checkpoint's label as `canEdit` may read it. */
export function checkpointLabel(
  c: { kind: CheckpointKind; label: string; editorLabel?: string },
  canEdit: boolean
): string {
  if (canEdit && c.editorLabel !== undefined) return c.editorLabel;
  if (LEGACY_REMAP.test(c.label)) return REMAP_LABEL;
  if (LEGACY_REPAIR.test(c.label)) return REPAIR_LABEL;
  // A generate row written before the ruling: its label IS the prompt.
  if (!canEdit && c.kind === "generate" && c.editorLabel === undefined) return GENERATED_LABEL;
  return c.label;
}

/** A chat message without its editor-only field (never on the wire). */
function wire(m: StoredChatMessage, text: string): ChatMessage {
  const { editorText: _detail, ...rest } = m;
  return { ...rest, text };
}

/** The two readings of one stored message: the owner's/editors' and a viewer's. */
export function chatVariants(m: StoredChatMessage): { editor: ChatMessage; viewer: ChatMessage } {
  return { editor: wire(m, m.editorText ?? m.text), viewer: wire(m, m.text) };
}

/**
 * The chat log as `canEdit` may read it. `legacyPrompts` are the labels of this dashboard's
 * pre-ruling generate checkpoints — the prompts their user messages repeat, redacted for a
 * viewer. A pre-ruling repair note named its tools: neutral for everyone.
 */
export function chatFor(
  log: readonly StoredChatMessage[],
  canEdit: boolean,
  legacyPrompts: ReadonlySet<string>
): ChatMessage[] {
  return log.map((m) => {
    if (m.kind === "drift_repaired") return wire(m, REPAIR_CHAT);
    const { editor, viewer } = chatVariants(m);
    if (canEdit) return editor;
    if (m.editorText === undefined && m.author === "user" && legacyPrompts.has(m.text))
      return wire(m, GENERATED_LABEL);
    return viewer;
  });
}
