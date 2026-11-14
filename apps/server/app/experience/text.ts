import { type MessageLike, isLocalizedValue, messageOf } from "@genui/i18n";
import { LocalizedText } from "@loomwork/ui-core";

/** genUI's message → loom-ui's label. A bare string becomes `key = text` (the catalogue's own keying). */
export function toLocalizedText(m: MessageLike): LocalizedText {
  return isLocalizedValue(m) ? { key: m.key, fallback: m.defaultMessage } : { key: m, fallback: m };
}

/** The inverse: a label whose key IS its text was a bare string. `params` do not survive (finding at convert). */
export function toMessageLike(l: LocalizedText): MessageLike {
  return l.key === l.fallback
    ? l.fallback
    : { kind: "localized", key: l.key, defaultMessage: l.fallback };
}

export function isLocalizedText(v: unknown): v is LocalizedText {
  return LocalizedText.safeParse(v).success;
}

export { messageOf };
