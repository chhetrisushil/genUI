import { createSignal } from "@genui/client";

export type Route =
  | { page: "home"; applicationId?: string }
  | { page: "wizard"; prompt?: string }
  | { page: "studio"; dashboardId: string; autofocusRefine?: boolean; shareToken?: string }
  | { page: "shared"; token: string }
  | { page: "changelists" }
  | { page: "experiment"; experimentId: string }
  | { page: "console" }
  | { page: "console-app"; applicationId: string };

function parse(): Route {
  const hash = location.hash.replace(/^#/, "");
  const [pathPart, queryPart] = hash.split("?");
  const query = new URLSearchParams(queryPart ?? "");
  const studio = /^\/d\/([^/?]+)/.exec(pathPart);
  if (studio)
    return {
      page: "studio",
      dashboardId: studio[1],
      autofocusRefine: query.has("refine"),
      ...(query.get("share") && { shareToken: query.get("share") as string }),
    };
  const shared = /^\/s\/([^/?]+)/.exec(pathPart);
  if (shared) return { page: "shared", token: shared[1] };
  const exp = /^\/x\/([^/?]+)/.exec(pathPart);
  if (exp) return { page: "experiment", experimentId: exp[1] };
  const consoleApp = /^\/console\/a\/([^/?]+)/.exec(pathPart);
  if (consoleApp) return { page: "console-app", applicationId: consoleApp[1] };
  if (pathPart === "/console") return { page: "console" };
  if (pathPart === "/changelists") return { page: "changelists" };
  if (pathPart === "/wizard")
    return { page: "wizard", ...(query.get("p") && { prompt: query.get("p") as string }) };
  // Authoring a page for a target application: `#/?app=<id>` grounds generation on
  // the app's brand guide and attaches the new page to it (console flow).
  return { page: "home", ...(query.get("app") && { applicationId: query.get("app") as string }) };
}

export const route = createSignal<Route>(parse());
window.addEventListener("hashchange", () => route.set(parse()));

export function go(hash: string): void {
  location.hash = hash;
}
