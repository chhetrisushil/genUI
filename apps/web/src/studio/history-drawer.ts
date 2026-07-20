import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { CheckpointDetail, CheckpointKind } from "@genui/shared";

// The version-history scrubber: one dot per checkpoint (sized/colored by
// kind), click to preview. Emits `select-checkpoint` {checkpoint|null},
// `restore-checkpoint` {checkpoint}, `fork-checkpoint` {checkpoint}.

const KIND_ICON: Record<CheckpointKind, string> = {
  generate: "✦",
  prompt: "✎",
  visual: "▦",
  repair: "🔧",
  fork: "⑂",
  restore: "↺",
  remap: "⇄",
  publish: "🚀",
  variant: "🧪",
};

@customElement("history-drawer")
export class HistoryDrawer extends LitElement {
  @property({ attribute: false }) checkpoints: CheckpointDetail[] = [];
  @property({ attribute: false }) viewing: CheckpointDetail | null = null;

  static styles = css`
    :host {
      display: block;
      border-top: 1px solid var(--gx-border);
      background: var(--gx-panel);
      padding: 10px 16px 12px;
      flex: none;
    }
    .rail {
      display: flex;
      align-items: center;
      gap: 4px;
      overflow-x: auto;
      padding: 6px 2px;
    }
    .line {
      flex: none;
      width: 22px;
      height: 2px;
      background: var(--gx-border);
    }
    .node {
      flex: none;
      display: flex;
      flex-direction: column;
      align-items: center;
      cursor: pointer;
      position: relative;
    }
    .dot {
      width: 26px;
      height: 26px;
      border-radius: 50%;
      background: var(--gx-panel-2);
      border: 2px solid var(--gx-border);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      color: var(--gx-text-dim);
      transition: all 0.15s;
    }
    .node:hover .dot {
      border-color: var(--gx-accent);
      color: var(--gx-text);
    }
    .node.current .dot {
      border-color: var(--gx-accent);
      background: var(--gx-accent-soft);
      color: var(--gx-accent);
    }
    .node.viewing .dot {
      border-color: #fbbf24;
      background: rgba(251, 191, 36, 0.15);
      color: #fbbf24;
    }
    .seq {
      font-size: 9px;
      color: var(--gx-text-dim);
      margin-top: 3px;
    }
    .node .tip {
      display: none;
      position: absolute;
      bottom: 40px;
      left: 50%;
      transform: translateX(-50%);
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 8px;
      padding: 7px 10px;
      font-size: 11px;
      white-space: nowrap;
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      z-index: 40;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
      color: var(--gx-text);
    }
    .node:hover .tip {
      display: block;
    }
    .label {
      font-size: 11px;
      color: var(--gx-text-dim);
      margin-bottom: 6px;
      display: flex;
      justify-content: space-between;
    }
  `;

  render() {
    if (this.checkpoints.length === 0) return nothing;
    const head = this.checkpoints[this.checkpoints.length - 1];
    return html`
      <div class="label">
        <span>History — ${this.checkpoints.length} checkpoint${this.checkpoints.length > 1 ? "s" : ""}</span>
        <span>every prompt & visual edit is a restorable version</span>
      </div>
      <div class="rail">
        ${this.checkpoints.map(
          (c, i) => html`
            ${i > 0 ? html`<span class="line"></span>` : nothing}
            <span
              class="node ${this.viewing?.id === c.id ? "viewing" : ""} ${!this.viewing && c.id === head.id ? "current" : ""}"
              @click=${() =>
                this.dispatchEvent(
                  new CustomEvent("select-checkpoint", {
                    // Clicking the latest checkpoint always returns to live
                    // "latest" (null) — no read-only preview banner.
                    detail: c.id === head.id ? null : c,
                    bubbles: true,
                    composed: true,
                  })
                )}
            >
              <span class="dot">${KIND_ICON[c.kind] ?? "•"}</span>
              <span class="seq">v${c.seq}</span>
              <span class="tip">${c.kind}: ${c.label}</span>
            </span>
          `
        )}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "history-drawer": HistoryDrawer;
  }
}
