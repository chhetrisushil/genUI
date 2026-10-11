// Authoring app bootstrap: register the shell custom element. All other
// components are imported (and thus registered) transitively by the shell.
import { initLocale, startLocalizationReporting } from "@genui/i18n/browser";
import "@genui/client/locale-picker";
import "./ui/authoring-app.js";

// Resolve the locale before the shell paints, so the UI never flashes English
// and then swaps. English resolves without a network round trip.
void initLocale();
// A missing translation has no visible symptom — the reader gets English and
// never files a bug. This is how the gap becomes visible to us (PRD §45).
startLocalizationReporting();
