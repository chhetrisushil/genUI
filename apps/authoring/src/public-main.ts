// Chrome-less published-dashboard entry (served at /a/:token). Registers the
// public view element; it reads the token from the path and renders login-free.
import { initLocale, startLocalizationReporting } from "@genui/i18n/browser";
import "./ui/public-dashboard.js";

// A published link is opened by people outside the organisation, so the locale
// matters most here: ?locale= on the link, otherwise the visitor's browser.
void initLocale();
// A missing translation has no visible symptom — the reader gets English and
// never files a bug. This is how the gap becomes visible to us (PRD §45).
startLocalizationReporting();
