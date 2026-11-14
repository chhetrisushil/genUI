// apps/server/app/authoring/text.ts
import { type MessageLike, isLocalizedValue } from "@genui/i18n";
import type { LocalizedText } from "@loomwork/ui-core";
import { toLocalizedText } from "../experience/text";

// MessageLike → LocalizedText (spec §4.4: a bare string becomes `key = text`), reusing the
// dashboard bridge's mapping (`experience/text.ts`), plus the authoring guard the plan adds
// (U4): loom-ui's LocalizedText has NO `params`, so a message that carries them is NOT silently
// converted. `message-params-unsupported` is a blocking finding unless the caller opted in to the
// loss, which is then reported (and listed for the audit sidecar), never silent.

export type MessageOutcome =
  | { ok: true; text: LocalizedText; droppedParams?: Record<string, unknown> }
  | { ok: false; code: "invalid-text" | "message-params-unsupported"; reason: string };

/** Whether `v` is a message the converter can read at all (a non-empty string, or a localized value with a key). */
export function isReadableMessage(v: unknown): v is MessageLike {
  return (typeof v === "string" && v !== "") || (isLocalizedValue(v) && v.key !== "");
}

export function messageToText(v: unknown, acceptParamLoss: boolean): MessageOutcome {
  if (!isReadableMessage(v))
    return {
      ok: false,
      code: "invalid-text",
      reason: "not a message (a non-empty string, or a localized value with a key)",
    };
  if (isLocalizedValue(v) && v.params !== undefined) {
    if (!acceptParamLoss)
      return {
        ok: false,
        code: "message-params-unsupported",
        reason: `message "${v.key}" carries params, which loom-ui's LocalizedText cannot hold`,
      };
    return { ok: true, text: toLocalizedText(v), droppedParams: v.params };
  }
  return { ok: true, text: toLocalizedText(v) };
}
