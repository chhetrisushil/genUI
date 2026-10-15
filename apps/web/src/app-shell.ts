import { formatList, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { keyed } from "lit/directives/keyed.js";
import { watch } from "./lib/signal-controller.js";
import { route } from "./router.js";
import {
  authMode,
  authModeFailed,
  client,
  loadAuthMode,
  localeVersion,
  loginAs,
  loginWithPassword,
  restoreSession,
  session,
  showToast,
  signOut,
  toast,
} from "./state.js";
import "./pages/home-page.js";
import "./pages/studio-page.js";
import "./pages/wizard-page.js";
import "./pages/shared-page.js";
import "./pages/changelists-page.js";
import "./pages/experiment-page.js";
import "./pages/console-page.js";
import "./pages/console-app-page.js";
import "@genui/client/locale-picker";
import "./notifications-bell.js";

@customElement("genui-app")
export class GenuiApp extends LitElement {
  @state() private ready = false;
  @state() private users: { id: string; name: string; allowedRegions: string[] }[] = [];
  @state() private signInError: string | null = null;
  @state() private signingIn = false;

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    header {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 0 18px;
      height: 52px;
      border-bottom: 1px solid var(--gx-border);
      background: var(--gx-panel);
      flex: none;
    }
    .brand {
      font-weight: 700;
      letter-spacing: -0.02em;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 15px;
    }
    .brand .spark {
      color: var(--gx-accent);
      font-size: 17px;
    }
    .spacer {
      flex: 1;
    }
    main {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    select {
      background: var(--gx-panel-2);
      color: var(--gx-text);
      border: 1px solid var(--gx-border);
      border-radius: 8px;
      padding: 6px 10px;
      font: inherit;
      cursor: pointer;
    }
    .rbac {
      font-size: 11px;
      color: var(--gx-text-dim);
    }
    .navlink {
      font-size: 12px;
      color: var(--gx-text-dim);
      cursor: pointer;
    }
    .navlink:hover {
      color: var(--gx-text);
    }
    .toast {
      position: fixed;
      bottom: 22px;
      /* Centred, not edge-anchored: 50% + a symmetric translate is the same in
         both directions, so this stays physical deliberately. */
      left: 50%;
      transform: translateX(-50%);
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-inline-start: 3px solid var(--gx-accent);
      color: var(--gx-text);
      border-radius: 8px;
      padding: 10px 16px;
      font-size: 13px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
      z-index: 100;
      max-width: 60vw;
    }
    .toast.error {
      border-inline-start-color: #f87171;
    }
    /* Login screen */
    .login {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .login-card {
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: 14px;
      padding: 36px 42px;
      text-align: center;
      max-width: 420px;
    }
    .login-card h1 {
      font-size: 22px;
      margin-bottom: 6px;
    }
    .login-card p {
      color: var(--gx-text-dim);
      font-size: 13px;
      margin-bottom: 22px;
      line-height: 1.5;
    }
    .login-card button {
      display: block;
      width: 100%;
      margin-bottom: 10px;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 10px;
      padding: 12px;
      font: inherit;
      cursor: pointer;
      transition: border-color 0.15s;
    }
    .login-card button:hover {
      border-color: var(--gx-accent);
    }
    .login-card label {
      display: block;
      text-align: start;
      font-size: 12px;
      color: var(--gx-text-dim);
      margin-bottom: 12px;
    }
    .login-card input {
      display: block;
      width: 100%;
      box-sizing: border-box;
      margin-top: 4px;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 8px;
      padding: 10px;
      font: inherit;
    }
    .login-error {
      color: #f87171;
      font-size: 12px;
      margin-bottom: 10px;
    }
    .login-card .who {
      font-weight: 600;
    }
    .login-card .scope {
      font-size: 11px;
      color: var(--gx-text-dim);
      margin-top: 2px;
    }
  `;

  constructor() {
    super();
    watch(this, route, session, toast, localeVersion, authModeFailed, authMode);
    localized(this);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.bootstrap();
  }

  /** Resilient bootstrap: the user directory and the saved session load
   * independently (one failing never blocks the other), and the directory
   * retries over a transient blip — e.g. a dev-server restart gap — before
   * giving up. Only warn when the app is genuinely unusable (no directory AND no
   * restored session, so the login picker can't render). */
  private async bootstrap(): Promise<void> {
    // The mode is public and decides everything below, so it is learned first. In password mode the
    // user directory needs a token (no picker to fill) and a stored id cannot restore a session.
    await loadAuthMode();
    if (authModeFailed.get()) {
      this.ready = true; // the sign-in card explains and offers Retry
      return;
    }
    if (authMode.get() === "password") {
      this.ready = true;
      return;
    }
    const [usersRes] = await Promise.allSettled([this.loadUsers(), restoreSession()]);
    if (usersRes.status === "rejected" && session.get() === null) {
      showToast(t("Server unreachable — is `pnpm dev:server` running?"), true);
    }
    this.ready = true;
  }

  private async loadUsers(): Promise<void> {
    // Retries bridge a ~1–2s restart gap so a momentary blip self-heals.
    const delays = [0, 600, 1400];
    for (let i = 0; i < delays.length; i++) {
      if (delays[i] > 0) await new Promise((r) => setTimeout(r, delays[i]));
      try {
        this.users = (await client.listUsers()).users;
        return;
      } catch (err) {
        if (i === delays.length - 1) throw err;
      }
    }
  }

  render() {
    if (!this.ready) return nothing;
    const user = session.get();
    if (!user) return this.renderLogin();
    const r = route.get();
    return html`
      <header>
        <span class="brand" @click=${() => (location.hash = "")}>
          <span class="spark">✦</span> GenUI
        </span>
        <span class="navlink" @click=${() => (location.hash = "/console")}>${t("Console")}</span>
        <span class="navlink" @click=${() => (location.hash = "/changelists")}
          >${t("Changelists")}</span
        >
        <span class="spacer"></span>
        <genui-locale-picker></genui-locale-picker>
        ${keyed(user.id, html`<notifications-bell></notifications-bell>`)}
        ${
          authMode.get() === "password"
            ? html`<span class="rbac">
                ${user.name}
                ${user.allowedRegions.length === 4 ? t("all regions") : formatList(user.allowedRegions)}
                <button @click=${() => void signOut()}>${t("Sign out")}</button>
              </span>`
            : html`<span class="rbac">
          ${t("viewing as")}
          <select
            aria-label=${t("View as another user")}
            .value=${user.id}
            @change=${(e: Event) => this.switchUser((e.target as HTMLSelectElement).value)}
          >
            ${this.users.map((u) => html`<option value=${u.id} ?selected=${u.id === user.id}>${u.name}</option>`)}
          </select>
          ${user.allowedRegions.length === 4 ? t("all regions") : formatList(user.allowedRegions)}
        </span>`
        }
      </header>
      <main>
        ${keyed(
          // Include the active user so switching identity remounts the page and
          // reloads its data as that user (RBAC-aware).
          //
          // `localeVersion` is in the key for the same reason: dashboard CONTENT is
          // translated server-side, so unlike the chrome it cannot re-render from a
          // catalogue already in the browser — the page has to ask again. Remounting
          // on a locale change makes every page refetch without each one needing to
          // know it should.
          `${user.id}|${localeVersion.get()}|${r.page === "studio" ? `${r.dashboardId}:${r.shareToken ?? ""}` : r.page === "shared" ? r.token : r.page === "experiment" ? r.experimentId : r.page === "console-app" ? `console:${r.applicationId}` : r.page === "wizard" ? `wizard:${r.prompt ?? ""}` : r.page === "home" ? `home:${r.applicationId ?? ""}` : r.page}`,
          r.page === "home"
            ? html`<home-page .applicationId=${r.applicationId ?? ""}></home-page>`
            : r.page === "wizard"
              ? html`<wizard-page .prompt=${r.prompt ?? ""}></wizard-page>`
              : r.page === "studio"
                ? html`<studio-page
                    .dashboardId=${r.dashboardId}
                    .autofocusRefine=${r.autofocusRefine ?? false}
                    .guestShareToken=${r.shareToken ?? ""}
                  ></studio-page>`
                : r.page === "shared"
                  ? html`<shared-page .token=${r.token}></shared-page>`
                  : r.page === "changelists"
                    ? html`<changelists-page></changelists-page>`
                    : r.page === "console"
                      ? html`<console-page></console-page>`
                      : r.page === "console-app"
                        ? html`<console-app-page .applicationId=${r.applicationId}></console-app-page>`
                        : html`<experiment-page .experimentId=${r.experimentId}></experiment-page>`
        )}
      </main>
      ${
        toast.get()
          ? html`<div class="toast ${toast.get()?.error ? "error" : ""}">${toast.get()?.text}</div>`
          : nothing
      }
    `;
  }

  private renderLogin() {
    if (authModeFailed.get()) {
      return html`
        <div class="login">
          <div class="login-card">
            <h1><span style="color:var(--gx-accent)">✦</span> GenUI</h1>
            <p role="alert">${t("Could not reach the server to check how to sign in.")}</p>
            <button @click=${() => void this.bootstrap()}>${t("Retry")}</button>
          </div>
        </div>
      `;
    }
    if (authMode.get() === "password") return this.renderPasswordLogin();
    return html`
      <div class="login">
        <div class="login-card">
          <h1><span style="color:var(--gx-accent)">✦</span> GenUI</h1>
          <p>
            ${t(
              "Describe the dashboard you need and the agent builds it live — wired to real data, saved as a deterministic blueprint. Pick a demo identity:"
            )}
          </p>
          ${this.users.map(
            (u) => html`
              <button @click=${() => this.switchUser(u.id)}>
                <div class="who">${u.name}</div>
                <div class="scope">
                  ${
                    u.allowedRegions.length === 4
                      ? t("Access: all regions")
                      : t("Access: {regions} only", { regions: formatList(u.allowedRegions) })
                  }
                </div>
              </button>
            `
          )}
        </div>
      </div>
    `;
  }

  private renderPasswordLogin() {
    return html`
      <div class="login">
        <form class="login-card" autocomplete="on" @submit=${(e: SubmitEvent) => void this.submitSignIn(e)}>
          <h1><span style="color:var(--gx-accent)">✦</span> GenUI</h1>
          <p>${t("Sign in to describe the dashboard you need.")}</p>
          <label>
            ${t("User")}
            <input name="username" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" required />
          </label>
          <label>
            ${t("Password")}
            <input name="password" type="password" autocomplete="current-password" required />
          </label>
          ${this.signInError !== null ? html`<div class="login-error" role="alert">${this.signInError}</div>` : nothing}
          <button type="submit" ?disabled=${this.signingIn}>${t("Sign in")}</button>
        </form>
      </div>
    `;
  }

  private async submitSignIn(e: SubmitEvent): Promise<void> {
    e.preventDefault(); // never let the form navigate: that would put the fields in the URL
    const form = e.target as HTMLFormElement;
    const user = (form.elements.namedItem("username") as HTMLInputElement).value;
    const pw = form.elements.namedItem("password") as HTMLInputElement;
    this.signingIn = true;
    this.signInError = null;
    try {
      const out = await loginWithPassword(user, pw.value);
      if (!out.ok) {
        this.signInError =
          out.reason === "invalid"
            ? t("Invalid user or password.")
            : out.reason === "missing"
              ? t("Enter your user and password.")
              : t("Could not sign in. Try again.");
      }
    } finally {
      pw.value = ""; // cleared whatever the outcome
      this.signingIn = false;
    }
  }

  private switchUser(userId: string): void {
    void loginAs(userId)
      .then(() => showToast(t("Now viewing as {user}", { user: userId })))
      .catch(() => showToast(t("login failed"), true));
  }
}
