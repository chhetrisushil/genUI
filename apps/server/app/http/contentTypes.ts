// Content types for the built browser apps. The web app's static serving (server.ts) uses this as is;
// the authoring app's (authoringStatic.ts) extends it. `.map` is deliberately absent: nothing here
// serves source maps.
export const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
