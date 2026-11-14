import { formattingLocale, onLocaleChange } from "@genui/i18n/browser";
import { setLocale as setLoomUiLocale } from "@loomwork/ui-renderer-lit";

/**
 * loom-ui's widgets format numbers and dates for THEIR locale; it follows genUI's FORMATTING
 * locale (what the reader asked for, whether or not a catalogue exists for it — a German reader
 * without a `de.json` still gets German digits). Labels are not the widgets' concern: the server
 * compiles them for the requested locale and the page refetches on a switch.
 */
export function bridgeLoomUiLocale(): () => void {
  setLoomUiLocale(formattingLocale());
  return onLocaleChange(() => setLoomUiLocale(formattingLocale()));
}
