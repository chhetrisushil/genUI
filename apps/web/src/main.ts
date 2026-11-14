import { initLocale, startLocalizationReporting } from "@genui/i18n/browser";
import "@loomwork/ui-renderer-lit/register";
import "./app-shell.js";

// Resolve and load the locale before the shell paints. It costs one request (none
// for English, which needs no catalogue), and it is what stops the app flashing
// English and then swapping to the user's language a moment later.
void initLocale();
// A missing translation has no visible symptom — the reader gets English and
// never files a bug. This is how the gap becomes visible to us (PRD §45).
startLocalizationReporting();
