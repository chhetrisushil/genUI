import { createServerI18n } from "@genui/i18n/node";

/**
 * The process-wide catalogue reader.
 *
 * Note what this is NOT: an active locale. One server serves every locale at once,
 * so nothing here is stateful per language — callers ask for a translator bound to
 * the locale they resolved from the request (`serverI18n.forRequest(req.headers)`)
 * and use it for that response only.
 *
 * Catalogues are read from repo-root `locales/`, the same files the browser fetches,
 * so a server-rendered string and a client-rendered one can never disagree.
 */
export const serverI18n = createServerI18n();
