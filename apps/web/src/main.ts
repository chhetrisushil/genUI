import { initLocale } from "@genui/i18n/browser";
import "@genui/widgets-lit";
import "./app-shell.js";

// Resolve and load the locale before the shell paints. It costs one request (none
// for English, which needs no catalogue), and it is what stops the app flashing
// English and then swapping to the user's language a moment later.
void initLocale();
