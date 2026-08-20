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
export const serverI18n = createServerI18n({
  // Locales the product supports ahead of the translation team shipping files for
  // them. GENERATED dashboard content is translated at runtime, so it needs no
  // catalogue — listing a tag here makes it selectable, and chrome falls back to
  // English string by string until <tag>.json arrives.
  additional: (process.env.GENUI_LOCALES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== ""),
});
