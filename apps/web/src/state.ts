import { GenUIClient, createSignal, signInWithPassword } from "@genui/client";
import { currentLocale, onLocaleChange } from "@genui/i18n/browser";
import type { UserInfo } from "@genui/shared";
import { bridgeLoomUiLocale } from "./lib/loom-ui-locale.js";

// App-global session state. One client per tab; login persists per-user token
// only for the session (switching users re-logs-in — the RBAC demo lever).

export const client = new GenUIClient();

// GENERATED dashboard text — titles, notes, measure names — is translated
// server-side, so the client has to say which language it wants. The chrome
// re-renders from the catalogue in the browser; content needs a round trip, which
// is why `localeVersion` exists: components watch it and refetch.
client.locale = currentLocale();

/** Bumped on every locale change, so views can re-request server-rendered text. */
export const localeVersion = createSignal(0);

bridgeLoomUiLocale();
onLocaleChange((locale) => {
  client.locale = locale;
  localeVersion.update((n) => n + 1);
});
export const session = createSignal<UserInfo | null>(null);
export const toast = createSignal<{ text: string; error?: boolean } | null>(null);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(text: string, error = false): void {
  toast.set({ text, error });
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.set(null), 4200);
}

/** Which sign-in the server expects; learned unauthenticated from `GET /api/auth/mode` at boot. */
export const authMode = createSignal<"open" | "password">("open");

/** True when the mode could not be learned (a 5xx / network blip): the sign-in shows a Retry. */
export const authModeFailed = createSignal(false);

export async function loadAuthMode(): Promise<void> {
  try {
    // The client maps ONLY a 404 (an older server without the endpoint) to the demo picker.
    authMode.set((await client.authMode()).authMode);
    authModeFailed.set(false);
  } catch {
    authModeFailed.set(true); // never guess "open": in password mode that shows an empty picker
  }
}

/** Demo (open-mode) identity switch: a known user id, no credential. */
export async function loginAs(userId: string): Promise<void> {
  client.closeEvents();
  const res = await client.login(userId);
  session.set(res.user);
  sessionStorage.setItem("genui.user", userId);
}

/**
 * Password-mode sign-in. The password lives only in this call's arguments and the request body:
 * it is never written to storage or the URL, and nothing about the session is persisted (a reload
 * asks again, because re-logging in from a stored user id would need the password).
 */
export async function loginWithPassword(userId: string, password: string) {
  client.closeEvents();
  const out = await signInWithPassword((u, p) => client.login(u, p), userId, password);
  if (out.ok) session.set(out.user.user);
  return out;
}

export async function signOut(): Promise<void> {
  client.closeEvents();
  try {
    await client.logout();
  } catch {
    // The token is forgotten locally either way; expiry bounds it server-side.
  }
  session.set(null);
  sessionStorage.removeItem("genui.user");
}

export async function restoreSession(): Promise<void> {
  if (authMode.get() === "password") return; // never re-login from a stored id without the password
  const saved = sessionStorage.getItem("genui.user");
  if (saved !== null) {
    try {
      await loginAs(saved);
    } catch {
      sessionStorage.removeItem("genui.user");
    }
  }
}
