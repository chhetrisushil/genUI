import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { ShareAccess, ShareMode } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { client, showToast } from "../state.js";

// Share dialog: Live (viewers re-execute with their own permissions) vs
// Snapshot (today's data frozen into the link). Emits `close`.

@customElement("share-dialog")
export class ShareDialog extends LitElement {
  @property() dashboardId = "";
  @state() private mode: ShareMode = "live";
  @state() private accessLevel: ShareAccess = "review";
  @state() private url: string | null = null;
  @state() private working = false;

  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 60;
    }
    .dialog {
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: 14px;
      padding: 22px;
      width: 430px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.6);
    }
    h2 {
      font-size: 16px;
      margin-bottom: 14px;
    }
    .option {
      display: flex;
      gap: 10px;
      padding: 12px;
      border: 1px solid var(--gx-border);
      border-radius: 10px;
      cursor: pointer;
      margin-bottom: 8px;
      transition: border-color 0.15s;
    }
    .option.active {
      border-color: var(--gx-accent);
      background: var(--gx-accent-soft);
    }
    .option input {
      accent-color: var(--gx-accent);
    }
    .option .name {
      font-weight: 600;
      font-size: 13px;
    }
    .option .desc {
      font-size: 11.5px;
      color: var(--gx-text-dim);
      margin-top: 2px;
      line-height: 1.45;
    }
    .actions {
      display: flex;
      gap: 8px;
      margin-top: 16px;
      justify-content: flex-end;
    }
    button {
      font: inherit;
      border-radius: 9px;
      padding: 8px 16px;
      cursor: pointer;
      border: 1px solid var(--gx-border);
      background: var(--gx-panel-2);
      color: var(--gx-text);
    }
    button.primary {
      background: var(--gx-accent);
      border-color: var(--gx-accent);
      color: white;
      font-weight: 600;
    }
    button:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .link {
      display: flex;
      gap: 8px;
      margin-top: 14px;
    }
    .link input {
      flex: 1;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 8px;
      color: var(--gx-text);
      padding: 8px 10px;
      font: inherit;
      font-size: 12px;
    }
  `;

  render() {
    return html`
      <div class="backdrop" @click=${(e: Event) => {
        if (e.target === e.currentTarget) this.close();
      }}>
        <div class="dialog">
          <h2>${t("Share dashboard")}</h2>
          ${([
            {
              mode: "live" as const,
              name: t("Live blueprint"),
              desc: t(
                "Viewers re-execute the blueprint with THEIR permissions — same dashboard, their data. Bob will only see EMEA."
              ),
            },
            {
              mode: "snapshot" as const,
              name: t("Frozen snapshot"),
              desc: t(
                "Freeze the data you see right now into the link — ideal for pointing at a specific anomaly. Identical for every viewer."
              ),
            },
          ]).map(
            (o) => html`
              <label class="option ${this.mode === o.mode ? "active" : ""}" @click=${() => (this.mode = o.mode)}>
                <input type="radio" name="mode" .checked=${this.mode === o.mode} />
                <span>
                  <div class="name">${o.name}</div>
                  <div class="desc">${o.desc}</div>
                </span>
              </label>
            `
          )}
          ${
            this.mode === "live"
              ? html`<div style="margin-top:6px">
                <div style="font-size:11px;color:var(--gx-text-dim);margin-bottom:6px">${t("Recipient can")}</div>
                <div style="display:flex;gap:8px">
                  <label class="option ${this.accessLevel === "review" ? "active" : ""}" style="flex:1;margin:0" @click=${() => (this.accessLevel = "review")}>
                    <input type="radio" name="acc" .checked=${this.accessLevel === "review"} />
                    <span><div class="name">${t("Review")}</div><div class="desc">${t("Live preview + drop pin-comments.")}</div></span>
                  </label>
                  <label class="option ${this.accessLevel === "edit" ? "active" : ""}" style="flex:1;margin:0" @click=${() => (this.accessLevel = "edit")}>
                    <input type="radio" name="acc" .checked=${this.accessLevel === "edit"} />
                    <span><div class="name">${t("Co-edit")}</div><div class="desc">${t("Edit layout, refine, remap data.")}</div></span>
                  </label>
                </div>
              </div>`
              : nothing
          }
          ${
            this.url
              ? html`<div class="link">
                <input readonly .value=${`${location.origin}/#${this.url}`} />
                <button class="primary" @click=${() => this.copy()}>${t("Copy")}</button>
              </div>`
              : nothing
          }
          <div class="actions">
            <button @click=${() => this.close()}>${t("Close")}</button>
            <button class="primary" ?disabled=${this.working} @click=${() => this.create()}>
              ${this.working ? t("Creating…") : this.url ? t("New link") : t("Create link")}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private async create(): Promise<void> {
    this.working = true;
    try {
      const res = await client.share(
        this.dashboardId,
        this.mode,
        this.mode === "live" ? this.accessLevel : "review"
      );
      this.url = res.url;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.working = false;
    }
  }

  private copy(): void {
    if (this.url !== null) {
      void navigator.clipboard.writeText(`${location.origin}/#${this.url}`);
      showToast(t("Link copied"));
    }
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "share-dialog": ShareDialog;
  }
}
