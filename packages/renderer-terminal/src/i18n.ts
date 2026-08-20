import type { TranslateFn } from "@genui/i18n";
import { createCliI18n } from "@genui/i18n/node";

// Same shape as the TUI's: a terminal process has one locale for its whole life,
// taken from GENUI_LOCALE or the POSIX LC_*/LANG variables, with the catalogue read
// off disk from repo-root locales/.
const cli = createCliI18n();

// Explicitly annotated: without it tsc infers a type it cannot name portably across
// the workspace link (TS2742).
export const locale: string = cli.locale;
export const t: TranslateFn = cli.t;
