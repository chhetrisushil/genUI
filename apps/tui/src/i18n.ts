import type { TranslateFn } from "@genui/i18n";
import { createCliI18n } from "@genui/i18n/node";

// The TUI is a single-locale process, so the locale is resolved once at startup —
// from GENUI_LOCALE, else the POSIX LC_*/LANG variables — and the catalogue is read
// off disk from repo-root locales/, the same files the browser fetches over HTTP.
//
// There is no picker here: a terminal's language is the shell's language. Force one
// for a single run with `GENUI_LOCALE=de pnpm dev:tui`.
const cli = createCliI18n();

// Explicitly annotated: without it tsc infers a type it cannot name portably
// across the workspace link (TS2742).
export const locale: string = cli.locale;
export const t: TranslateFn = cli.t;
