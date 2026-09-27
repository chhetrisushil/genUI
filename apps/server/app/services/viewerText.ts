import { msg } from "@genui/i18n";
import type { ChatMessage, CheckpointKind } from "@genui/shared";

// ── What a checkpoint label, a chat line or a live event may say (user ruling) ─────────────
// Provider details — tool names, arguments, schema pins, scripts — never reach a viewer, and
// the words written beside a dashboard are read by its viewers too: a checkpoint label, a chat
// message, a live SSE frame, a notification. So those carry NO tool name for anyone (the owner
// and editors keep the detail in the developer view), and the owner's own words — the generate
// prompt and every refine instruction — only for the owner and editors: a viewer sees
// "Generated dashboard" / "Refined dashboard".
//
// Exemptions and known limits (user rulings):
// - `GET /authoring` and `POST /components/:id/remap` (the developer view and its remap) name
//   providers — edit rights only (`canEdit`); a viewer gets 403.
// - Tool-CATALOGUE notifications (tool_discovered / tool_changed / tool_removed) name tools: they
//   describe the catalogue every signed-in user can list, not any dashboard's providers.
// - An analyst answer (`/ask` → `/respond`) is model prose over the viewer's own question; no
//   redaction can cover free text, so a model that names a tool in its answer is a known limit.
//   (The reply to an AUTHORING turn — generate / refine / edit — is the editor's, like the
//   instruction it answers: a viewer reads "Updated the dashboard".)
//
// New writes store the neutral text and keep the editor-only detail beside it (the checkpoint's
// `editor_label`, a chat message's `editorText`); rows written before the ruling are redacted
// on the way out, by the shapes those writers used.

export const GENERATED_LABEL = msg("Generated dashboard");
export const REFINED_LABEL = msg("Refined dashboard");
/** A viewer's reading of the model's reply to an authoring turn (generate / refine / edit):
 * model prose can quote the hidden instruction verbatim ("Filtered to ACME as requested"). */
export const UPDATED_REPLY = msg("Updated the dashboard");
/** The chat line of a generation from a PRD: it carries no prompt text, so it is anyone's. */
export const PRD_CHAT = "📄 Generated from a PRD";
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
  if (!canEdit) {
    // A generate / refine row: its label is (or, before the ruling, WAS) the owner's words.
    if (c.kind === "generate") return GENERATED_LABEL;
    if (c.kind === "prompt") return REFINED_LABEL;
  }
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

/** The gate an analyst answer follows (`surfaceGate`): what makes an agent line the viewer's. */
const ANALYST_GATES = new Set(["clarification", "approval"]);

/**
 * The chat log as `canEdit` may read it. Every user-authored line is the owner's or an editor's
 * words — a generate prompt or a refine instruction — so a pre-ruling one (no `editorText`) is
 * redacted for a viewer: "Generated dashboard" when it repeats one of `legacyPrompts` (the labels
 * of this dashboard's pre-ruling generate checkpoints), "Refined dashboard" otherwise. A
 * pre-ruling agent line is an analyst answer — the viewer's to read — only when the last
 * non-agent line before it is the analyst's gate; any other (a reply to an authoring turn, or
 * one with nothing before it in a truncated log) reads "Updated the dashboard". A pre-ruling
 * repair note named its tools: neutral for everyone.
 */
export function chatFor(
  log: readonly StoredChatMessage[],
  canEdit: boolean,
  legacyPrompts: ReadonlySet<string>
): ChatMessage[] {
  let lastNonAgent: StoredChatMessage | undefined;
  return log.map((m) => {
    const before = lastNonAgent;
    if (m.author !== "agent") lastNonAgent = m;
    if (m.kind === "drift_repaired") return wire(m, REPAIR_CHAT);
    const { editor, viewer } = chatVariants(m);
    if (canEdit || m.editorText !== undefined) return canEdit ? editor : viewer;
    if (m.author === "user" && m.text !== PRD_CHAT)
      return wire(m, legacyPrompts.has(m.text) ? GENERATED_LABEL : REFINED_LABEL);
    if (m.author === "agent" && !(before?.kind !== undefined && ANALYST_GATES.has(before.kind)))
      return wire(m, UPDATED_REPLY);
    return viewer;
  });
}
