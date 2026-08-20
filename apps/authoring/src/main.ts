// Authoring app bootstrap: register the shell custom element. All other
// components are imported (and thus registered) transitively by the shell.
import { initLocale } from "@genui/i18n/browser";
import "@genui/widgets-lit";
import "./ui/authoring-app.js";

// Resolve the locale before the shell paints, so the UI never flashes English
// and then swaps. English resolves without a network round trip.
void initLocale();
