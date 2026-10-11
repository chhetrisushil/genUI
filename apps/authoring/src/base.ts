// Where this app is mounted. The main server serves the built authoring app under `/authoring/`
// (vite `base`), so every URL the app itself builds for a page of its own — the published link,
// and the token read back from it — goes through here. API and locale paths stay absolute
// (`/api/...`, `/locales/...`): they are same-origin on the main server and proxied in dev.

/** Vite's `base`, always with a trailing slash; "/" under vitest and anywhere unbundled. */
export const BASE: string = (() => {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const b = env?.BASE_URL ?? "/";
  return b.endsWith("/") ? b : `${b}/`;
})();

/** The path of the chrome-less published page for `token`. */
export const publicPagePath = (token: string): string => `${BASE}a/${token}`;

/** The published-page token in `pathname`, or "" when it is not a published-page path. */
export const tokenFromPath = (pathname: string): string => {
  if (!pathname.startsWith(BASE)) return "";
  const m = /^a\/([^/?]+)/.exec(pathname.slice(BASE.length));
  return m ? (m[1] ?? "") : "";
};
