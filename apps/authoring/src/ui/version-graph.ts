import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { VersionSummary } from "../api.js";
import { shortHash, tokens } from "./tokens.js";

export type VersionAction = "inspect" | "fork" | "rebase" | "merge-pick";

// The version DAG for a lineage, newest at the bottom. Each version is content-
// addressed; its parents (0 = genesis, 1 = linear, 2 = merge) are shown so the
// branch/merge topology is legible. Per-version actions drive fork/rebase/merge.
@customElement("version-graph")
export class VersionGraph extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .row {
        display: flex; align-items: center; gap: 10px;
        padding: 7px 10px; border: 1px solid var(--gx-border);
        border-radius: 8px; margin: 5px 0; background: var(--gx-panel);
      }
      .row.head { border-color: var(--gx-accent); box-shadow: 0 0 0 1px var(--gx-accent-soft); }
      .row.picked { border-color: var(--gx-amber); }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--gx-accent); flex: none; }
      .dot.merge { background: var(--gx-amber); }
      .dot.genesis { background: var(--gx-text-dim); }
      .meta { flex: 1; min-width: 0; }
      .hash { font-family: ui-monospace, Menlo, monospace; }
      .sub { font-size: 11px; }
      .acts { display: flex; gap: 4px; }
      .acts button { padding: 3px 7px; font-size: 11px; }
      .parents { font-size: 10px; }
    `,
  ];

  @property({ attribute: false }) versions: VersionSummary[] = [];
  @property() head = "";
  @property({ attribute: false }) mergePicks: string[] = [];
  constructor() {
    super();
    localized(this);
  }

  private act(action: VersionAction, hash: string) {
    this.dispatchEvent(
      new CustomEvent("version-action", { detail: { action, hash }, bubbles: true, composed: true })
    );
  }

  render() {
    return html`
      ${this.versions.map((v) => {
        const isHead = v.versionHash === this.head;
        const picked = this.mergePicks.includes(v.versionHash);
        const dotClass = v.parents.length === 0 ? "genesis" : v.parents.length >= 2 ? "merge" : "";
        return html`
          <div class="row ${isHead ? "head" : ""} ${picked ? "picked" : ""}">
            <span class="dot ${dotClass}"></span>
            <div class="meta">
              <div><span class="hash">${shortHash(v.versionHash)}</span> ${isHead ? html`<span class="tag" style="color:var(--gx-accent)">HEAD</span>` : ""}</div>
              <div class="sub muted">
                ${v.sourceKind} · ${t("{when, time, short}", { when: new Date(v.createdAt) })}
                ${v.parents.length > 0 ? html`· <span class="parents">←&nbsp;${v.parents.map(shortHash).join(", ")}</span>` : html`· ${t("genesis")}`}
              </div>
            </div>
            <div class="acts">
              <button title=${t("Inspect this version")} @click=${() => this.act("inspect", v.versionHash)}>${t("view")}</button>
              <button title=${t("Fork a new lineage at this version")} @click=${() => this.act("fork", v.versionHash)}>${t("fork")}</button>
              <button title=${t("Rebase this lineage's ops onto this version")} @click=${() => this.act("rebase", v.versionHash)}>${t("rebase→")}</button>
              <button title=${t("Pick for a three-plane merge")} class=${picked ? "primary" : ""} @click=${() => this.act("merge-pick", v.versionHash)}>${picked ? t("picked") : t("merge")}</button>
            </div>
          </div>
        `;
      })}
    `;
  }
}
