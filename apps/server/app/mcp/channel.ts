// Pure channel-URL parsing, kept out of ./server so a unit test can import it without loading the store
// (which opens its pools and runs the migration at import).

/** The URL prefix that carries the token when a host cannot send a header. */
export const TOKEN_PATH_PREFIX = "/t/";

/**
 * Split a request URL into the token it carries in its path (if any) and the
 * channel path underneath.
 *
 * A remote host is not always able to send an `Authorization` header — Claude's
 * web connectors, for one, offer a URL and OAuth and nothing in between. So the
 * secret may ride in the path instead: `/t/<token>` and `/t/<token>/app`. That
 * is the same capability-URL shape genUI already uses for published pages (an
 * unguessable token IS the grant), with the same caveat: a URL is likelier to be
 * logged or shoulder-surfed than a header, so prefer the header where the host
 * allows one.
 */
export function parseChannel(url: string | undefined): { token?: string; path: string } {
  const raw = (url ?? "/").split("?")[0];
  if (!raw.startsWith(TOKEN_PATH_PREFIX)) return { path: raw.replace(/\/+$/, "") };
  const rest = raw.slice(TOKEN_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash);
  return { ...(token !== "" && { token }), path: path.replace(/\/+$/, "") };
}
