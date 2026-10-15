import { isInvalidCredentials } from "./GenUIClient.js";

/**
 * The result of one password sign-in attempt, shaped for a form. A rejected attempt is `invalid`
 * whatever the cause (unknown user, wrong password, no password set): the server answers all of them
 * with one 401 and the UI must not say more. The password is used for the one call and appears
 * nowhere in the outcome.
 */
export type SignInOutcome<U> =
  | { ok: true; user: U }
  | { ok: false; reason: "missing" | "invalid" | "error"; detail?: string };

/**
 * Run a username + password sign-in. `login` is the surface's own client call. Empty fields are
 * refused locally (`missing`) without a request; a 401 is `invalid`; anything else (network, 5xx)
 * is `error` with the thrown message. The caller clears its password field after this resolves.
 */
export async function signInWithPassword<U>(
  login: (userId: string, password: string) => Promise<U>,
  userId: string,
  password: string
): Promise<SignInOutcome<U>> {
  const id = userId.trim();
  if (id === "" || password === "") return { ok: false, reason: "missing" };
  try {
    return { ok: true, user: await login(id, password) };
  } catch (err) {
    if (isInvalidCredentials(err)) return { ok: false, reason: "invalid" };
    return { ok: false, reason: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}
