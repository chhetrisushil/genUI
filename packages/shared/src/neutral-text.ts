import { msg } from "@genui/i18n";

// ── The neutral words a viewer reads in place of an editor's (provider-privacy rulings) ─────
// The server stores these in place of the owner's / an editor's own words (a generate prompt,
// a refine instruction, the model's reply to them) and of anything naming a provider (a remap,
// a repair). They are catalogue strings: every surface that shows one — the server's chat
// route, the web chat panel, the TUI chat, a live SSE frame — renders it through its
// translator (`localizeNeutral`), never raw. Any other chat text is authored and is not a key.

export const GENERATED_LABEL = msg("Generated dashboard");
export const REFINED_LABEL = msg("Refined dashboard");
/** A viewer's reading of the model's reply to an authoring turn (generate / refine / edit):
 * model prose can quote the hidden instruction verbatim ("Filtered to ACME as requested"). */
export const UPDATED_REPLY = msg("Updated the dashboard");
export const REMAP_LABEL = msg("Repointed a widget's data source");
export const REPAIR_LABEL = msg("Auto-repaired a data mapping");
export const REPAIR_CHAT = msg(
  "🔧 A backend data source changed shape — I repaired the mapping automatically."
);

const NEUTRAL: ReadonlySet<string> = new Set([
  GENERATED_LABEL,
  REFINED_LABEL,
  UPDATED_REPLY,
  REMAP_LABEL,
  REPAIR_LABEL,
  REPAIR_CHAT,
]);

/** Whether `text` is one of the neutral catalogue strings above. */
export function isNeutralText(text: string): boolean {
  return NEUTRAL.has(text);
}

/** `text` in the reader's language when it is a neutral catalogue string; authored text as is
 * (it is not a key — and passing it to a translator would parse its braces as ICU). */
export function localizeNeutral(text: string, t: (key: string) => string): string {
  return NEUTRAL.has(text) ? t(text) : text;
}
