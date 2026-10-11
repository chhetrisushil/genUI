import { ApiError, type DashboardHydration, createDashboardHydration } from "@genui/client";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { ExperienceWire, SharedViewResponse } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, session, showToast } from "../state.js";
import "../studio/dashboard-canvas.js";
import "../studio/legacy-notice.js";
import { emptyFrameContext } from "../studio/frame-context.js";
import { wireOf } from "../studio/wire.js";

// Shared view: read-only render of a live blueprint (hydrated with the
// VIEWER's permissions) or a frozen snapshot (embedded payloads, zero
// execution). One primary action: Fork & Remix.

@customElement("shared-page")
export class SharedPage extends LitElement {
  @property() token = "";
  @state() private view: SharedViewResponse | null = null;
  @state() private missing = false;
  /** 410 `{ archived: true }`: the dashboard exists but this version is archived (not "missing"). */
  @state() private archived = false;

  @state() private hydration: DashboardHydration | null = null;
  @state() private wire: ExperienceWire | null = null;
  private readonly frameCtx = emptyFrameContext();

  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
    }
    .banner {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 18px;
      background: var(--gx-panel);
      border-bottom: 1px solid var(--gx-border);
      font-size: 13px;
      flex: none;
    }
    .mode {
      border-radius: 999px;
      padding: 2px 10px;
      font-size: 11px;
      font-weight: 600;
    }
    .live {
      background: rgba(74, 222, 128, 0.12);
      color: #4ade80;
    }
    .snapshot {
      background: rgba(56, 189, 248, 0.12);
      color: #38bdf8;
    }
    .spacer {
      flex: 1;
    }
    .fork {
      background: var(--gx-accent);
      color: white;
      border: none;
      border-radius: 9px;
      padding: 8px 16px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    .fork.alt {
      background: var(--gx-panel-2);
      color: var(--gx-text);
      border: 1px solid var(--gx-border);
    }
    .dim {
      color: var(--gx-text-dim);
    }
    .missing {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--gx-text-dim);
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const view = await client.getShared(this.token);
      // A snapshot is frozen data seeded into the facade: its transport is never called.
      this.hydration = createDashboardHydration({
        transport:
          view.mode === "live"
            ? (req) => client.hydrate(req)
            : () => Promise.reject(new Error("a snapshot share does not hydrate")),
        dashboardId: view.dashboardId,
        ...(session.get() !== null && { principalId: session.get()?.id }),
        ...(view.mode === "live" && { shareToken: this.token }),
      });
      this.wire = wireOf(view);
      this.view = view;
    } catch (e) {
      if (e instanceof ApiError && e.archived) this.archived = true;
      else this.missing = true;
    }
  }

  disconnectedCallback(): void {
    this.hydration?.dispose();
    super.disconnectedCallback();
  }

  render() {
    if (this.archived) return html`<legacy-notice></legacy-notice>`;
    if (this.missing)
      return html`<div class="missing">
        ${t("This share link doesn't exist (or you need to log in).")}
      </div>`;
    const v = this.view;
    if (!v) return nothing;
    return html`
      <div class="banner">
        <strong>${v.title}</strong>
        <span class="dim">${t("shared by {who}", { who: v.sharedBy })}</span>
        <span class="mode ${v.mode}">
          ${
            v.mode === "live"
              ? v.access === "edit"
                ? t("LIVE · CO-AUTHOR — edit with your permissions")
                : t("LIVE · REVIEW — executed with your permissions")
              : t("SNAPSHOT — frozen {when, date, medium} {when, time, short}", {
                  when: new Date(v.sharedAt),
                })
          }
        </span>
        <span class="spacer"></span>
        ${
          // Forking copies the providers into a dashboard you own, so it needs edit rights —
          // a review or snapshot share is a viewer (the server answers 403).
          v.access === "edit"
            ? html`<button class="fork" @click=${() => go(`/d/${v.dashboardId}?share=${this.token}`)}>✎ ${t("Open co-author editor")}</button>
                <button class="fork alt" @click=${() => this.fork()}>⑂ ${t("Fork & Remix")}</button>`
            : nothing
        }
      </div>
      ${
        this.wire === null
          ? html`<legacy-notice></legacy-notice>`
          : html`<dashboard-canvas
            .wire=${this.wire}
            .hydration=${this.hydration}
            .frozenData=${v.mode === "snapshot" ? (v.data ?? {}) : null}
            .frame=${this.frameCtx}
          ></dashboard-canvas>`
      }
    `;
  }

  private async fork(): Promise<void> {
    try {
      const res = await client.forkShared(this.token);
      showToast(t("Forked into your workspace — try “filter for EMEA only”"));
      go(`/d/${res.dashboardId}?refine`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "shared-page": SharedPage;
  }
}
