import { SOURCE_LOCALE, formatMessage } from "@genui/i18n";

// @genui/shared is used by a browser with ONE ambient locale and by a server serving
// many locales at once, so nothing here may reach for an ambient translator. Every
// function in this package that emits user-facing text takes one as a parameter and
// falls back to English.

/**
 * Formats one ICU message. `t` from @genui/i18n satisfies this structurally, as does
 * a per-request translator from @genui/i18n/node.
 */
export type Translate = (message: string, params?: Record<string, unknown>) => string;

/**
 * The default: format the English source with no catalogue.
 *
 * It has to be the real ICU formatter, not a naive `{name}` substitution — these
 * messages use plurals, and a caller that passes no translator must still get
 * "at least 3 characters", never a raw `{count, plural, …}` leaking into the UI.
 * @genui/i18n's core entry is dependency-free and isomorphic, so importing it here
 * costs the browser bundle nothing it was not already carrying.
 */
export const englishSource: Translate = (message, params) =>
  formatMessage(message, SOURCE_LOCALE, params);
