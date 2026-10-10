import {
  type ChatMessage,
  type CheckpointKind,
  GENERATED_LABEL,
  type NotificationInfo,
  REFINED_LABEL,
  REMAP_LABEL,
  REPAIR_CHAT,
  REPAIR_LABEL,
  UPDATED_REPLY,
  localizeNeutral,
} from "@genui/shared";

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
//   are the authoring side's news (an editor hears of new backend capabilities), so a request
//   made AS A VIEWER (a share link that does not grant edit) never receives them
//   (`notificationsFor`).
// - An analyst answer (`/ask` → `/respond`) is model prose over the viewer's own question; no
//   redaction can cover free text, so a model that names a tool in its answer is a known limit.
//   (The reply to an AUTHORING turn — generate / refine / edit — is the editor's, like the
//   instruction it answers: a viewer reads "Updated the dashboard".)
//
// New writes store the neutral text and keep the editor-only detail beside it (the checkpoint's
// `editor_label`, a chat message's `editorText`); rows written before the ruling are redacted
// on the way out, by the shapes those writers used.

// The neutral words themselves are catalogue strings shared with the clients (@genui/shared
// `neutral-text`), so every surface renders them in its reader's language.
export {
  GENERATED_LABEL,
  REFINED_LABEL,
  REMAP_LABEL,
  REPAIR_CHAT,
  REPAIR_LABEL,
  UPDATED_REPLY,
} from "@genui/shared";

/** The chat line of a generation from a PRD: it carries no prompt text, so it is anyone's. */
export const PRD_CHAT = "📄 Generated from a PRD";

/**
 * A stored chat message: the wire message plus what never goes on the wire — `editorText`, the
 * editor-only reading of an authoring turn, and `analyst`, which marks an analyst answer (the
 * reply to the viewer's OWN question, which the viewer reads as written). Every agent line
 * written since the rulings carries one or the other; a line with neither is a pre-ruling row.
 */
export type StoredChatMessage = ChatMessage & { editorText?: string; analyst?: true };

/** A checkpoint's label as `canEdit` may read it. */
export function checkpointLabel(
  c: { kind: CheckpointKind; label: string; editorLabel?: string },
  canEdit: boolean
): string {
  // By the row's kind, never by its text: a remap or a repair names a provider in any wording
  // a pre-ruling writer used, so it is neutral for everyone.
  if (c.kind === "remap") return REMAP_LABEL;
  if (c.kind === "repair") return REPAIR_LABEL;
  if (canEdit && c.editorLabel !== undefined) return c.editorLabel;
  if (!canEdit) {
    // A generate / refine row: its label is (or, before the ruling, WAS) the owner's words.
    if (c.kind === "generate") return GENERATED_LABEL;
    if (c.kind === "prompt") return REFINED_LABEL;
  }
  return c.label;
}

/** A chat message without its server-only fields (never on the wire). */
function wire(m: StoredChatMessage, text: string): ChatMessage {
  const { editorText: _detail, analyst: _analyst, ...rest } = m;
  return { ...rest, text };
}

/** The two readings of one stored message: the owner's/editors' and a viewer's. */
export function chatVariants(m: StoredChatMessage): { editor: ChatMessage; viewer: ChatMessage } {
  return { editor: wire(m, m.editorText ?? m.text), viewer: wire(m, m.text) };
}

/** The gate an analyst answer follows (`surfaceGate`): what makes an agent line the viewer's. */
const ANALYST_GATES = new Set(["clarification", "approval"]);

/**
 * The chat log as `canEdit` may read it, its neutral lines in the reader's language (`t`).
 * - A line written since the rulings says which reading it has: `editorText` (an authoring turn:
 *   the editor's words, the viewer's neutral text) or `analyst` (the answer to the viewer's own
 *   question, as written). A repair note is neutral for everyone.
 * - A pre-ruling line (neither marker) is read by its shape. Every user-authored line is the
 *   owner's or an editor's words — "Generated dashboard" for a viewer when it repeats one of
 *   `legacyPrompts` (the labels of this dashboard's pre-ruling generate checkpoints), "Refined
 *   dashboard" otherwise. A pre-ruling agent line is an analyst answer only when the last
 *   non-agent line before it is the analyst's gate; any other (a reply to an authoring turn, or
 *   one with nothing before it in a truncated log) reads "Updated the dashboard".
 */
export function chatFor(
  log: readonly StoredChatMessage[],
  canEdit: boolean,
  legacyPrompts: ReadonlySet<string>,
  t: (key: string) => string = (k) => k
): ChatMessage[] {
  let lastNonAgent: StoredChatMessage | undefined;
  const read = (m: StoredChatMessage, text: string) => wire(m, localizeNeutral(text, t));
  return log.map((m) => {
    const before = lastNonAgent;
    if (m.author !== "agent") lastNonAgent = m;
    if (m.kind === "drift_repaired") return read(m, REPAIR_CHAT);
    if (canEdit) return read(m, m.editorText ?? m.text);
    if (m.editorText !== undefined || m.analyst === true) return read(m, m.text);
    if (m.author === "user" && m.text !== PRD_CHAT)
      return read(m, legacyPrompts.has(m.text) ? GENERATED_LABEL : REFINED_LABEL);
    if (m.author === "agent" && !(before?.kind !== undefined && ANALYST_GATES.has(before.kind)))
      return read(m, UPDATED_REPLY);
    return read(m, m.text);
  });
}

/**
 * The notification feed as a reader may see it. An editor (or an owner, or a request with no
 * share link) reads every notification as stored. A VIEWER — a request through a share link
 * that does not grant edit — reads only the kinds known to carry no provider detail, with only
 * the payload keys those kinds are known to carry; any other kind (the tool-catalogue notices, a
 * kind added later) is dropped. Fail closed: a kind not listed here never reaches a viewer.
 * A repair notice written before the ruling named its tools; that key is dropped for everyone.
 */
const VIEWER_SAFE_PAYLOAD: Partial<Record<NotificationInfo["type"], readonly string[]>> = {
  comment_added: ["dashboardId", "componentId", "by"],
  drift_repaired: ["dashboardId", "checkpointId"],
};

export function notificationsFor(
  list: readonly NotificationInfo[],
  isViewer: boolean
): NotificationInfo[] {
  const out: NotificationInfo[] = [];
  for (const n of list) {
    const keys = VIEWER_SAFE_PAYLOAD[n.type];
    if (isViewer && keys === undefined) continue; // not known viewer-safe: dropped
    const drop = (k: string) =>
      isViewer ? !keys?.includes(k) : n.type === "drift_repaired" && k === "tools";
    out.push({
      ...n,
      payload: Object.fromEntries(Object.entries(n.payload).filter(([k]) => !drop(k))),
    });
  }
  return out;
}
