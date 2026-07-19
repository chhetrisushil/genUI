import type { UserInfo } from "@genui/shared";
import { GenUIClient, createSignal } from "@genui/ui-sdk";

// App-global session state. One client per tab; login persists per-user token
// only for the session (switching users re-logs-in — the RBAC demo lever).

export const client = new GenUIClient();
export const session = createSignal<UserInfo | null>(null);
export const toast = createSignal<{ text: string; error?: boolean } | null>(null);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(text: string, error = false): void {
  toast.set({ text, error });
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.set(null), 4200);
}

export async function loginAs(userId: string): Promise<void> {
  client.closeEvents();
  const res = await client.login(userId);
  session.set(res.user);
  sessionStorage.setItem("genui.user", userId);
}

export async function restoreSession(): Promise<void> {
  const saved = sessionStorage.getItem("genui.user");
  if (saved !== null) {
    try {
      await loginAs(saved);
    } catch {
      sessionStorage.removeItem("genui.user");
    }
  }
}
