import { createSignal } from "@genui/ui-sdk";

export type Route =
  | { page: "home" }
  | { page: "studio"; dashboardId: string; autofocusRefine?: boolean }
  | { page: "shared"; token: string };

function parse(): Route {
  const hash = location.hash.replace(/^#/, "");
  const studio = /^\/d\/([^/?]+)/.exec(hash);
  if (studio) return { page: "studio", dashboardId: studio[1], autofocusRefine: hash.includes("refine") };
  const shared = /^\/s\/([^/?]+)/.exec(hash);
  if (shared) return { page: "shared", token: shared[1] };
  return { page: "home" };
}

export const route = createSignal<Route>(parse());
window.addEventListener("hashchange", () => route.set(parse()));

export function go(hash: string): void {
  location.hash = hash;
}
