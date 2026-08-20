import type { TranslateFn } from "@genui/i18n";
import { serverI18n } from "../i18n";

/**
 * The language the Slack bot speaks, as a workspace-level setting.
 *
 * Unlike an HTTP request there is no Accept-Language on a Slack event, and unlike
 * the web client there is no viewer to ask. Slack does know each user's locale, but
 * only behind a `users.info` call per message — a per-user bot language is a
 * deliberate next step, not something to infer here. A workspace speaks one
 * language in practice, so that is what this models: set `GENUI_SLACK_LOCALE`.
 *
 * Resolved lazily so the catalogue directory is read after boot, and so a locale
 * file shipped later is picked up on the next process start rather than never.
 */
let cached: { locale: string; t: TranslateFn } | undefined;

function resolved(): { locale: string; t: TranslateFn } {
  if (cached === undefined) {
    const locale = serverI18n.resolve(
      process.env.GENUI_SLACK_LOCALE ? [process.env.GENUI_SLACK_LOCALE] : []
    );
    cached = { locale, t: serverI18n.forLocale(locale) };
  }
  return cached;
}

export const slackLocale = (): string => resolved().locale;

/** Translate bot copy. Same signature as the client's `t`. */
export const t: TranslateFn = (message, params) => resolved().t(message, params);
