import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { type InboxItem, type PreviewPayload, client } from "../api.js";
import type { CanvasData } from "./preview-canvas.js";
import { shortHash, tokens } from "./tokens.js";
import "./preview-canvas.js";

// "Awaiting your approval": the pending approvals the SERVER says this user may vote on (the same
// `mayReview` rule: a listed approver or, in the opt-out, the creator; the panel still gates its
// buttons on canVote), newest first, a page at a time. An approver need not
// own the lineage, so opening one draws the bound version through the approver-scoped preview
// (samples only, no hydrate) — never the lineage routes. Approve / reject call the existing vote
// route; a settled or refused item leaves the list.
@customElement("approval-inbox")
export class ApprovalInbox extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; padding: 16px; overflow: auto; height: 100%; box-sizing: border-box; }
      .grid { display: grid; grid-template-columns: 340px 1fr; gap: 16px; }
      .item { padding: 9px 11px; border: 1px solid var(--gx-border); border-radius: 8px; margin-bottom: 8px; cursor: pointer; }
      .item:hover { background: var(--gx-panel-2); }
      .item.active { border-color: var(--gx-accent); background: var(--gx-accent-soft); }
      .item .t { font-weight: 500; }
      .item .s { font-size: 11px; color: var(--gx-text-dim); }
      .row { display: flex; gap: 8px; align-items: center; margin: 10px 0; flex-wrap: wrap; }
      .err { color: var(--gx-red); font-size: 12px; }
    `,
  ];

  @property({ attribute: false }) pageSize = 25;
  @state() private items: InboxItem[] = [];
  @state() private next?: string;
  @state() private loaded = false;
  @state() private selectedId = "";
  @state() private preview?: PreviewPayload;
  @state() private busy = false;
  @state() private err = "";

  constructor() {
    super();
    localized(this);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.load(true);
  }

  private async load(reset: boolean) {
    try {
      const page = await client.pendingApprovals({
        limit: this.pageSize,
        ...(!reset && this.next !== undefined && { after: this.next }),
      });
      this.items = reset ? page.items : [...this.items, ...page.items];
      this.next = page.next;
      this.err = "";
    } catch (e) {
      this.err = (e as Error).message;
    } finally {
      this.loaded = true;
    }
  }

  private async select(item: InboxItem) {
    this.selectedId = item.approvalId;
    this.preview = undefined;
    this.err = "";
    try {
      const p = await client.approvalPreview(item.approvalId);
      if (this.selectedId === item.approvalId) this.preview = p;
    } catch (e) {
      this.err = (e as Error).message;
    }
  }

  private async decide(item: InboxItem, decision: "approve" | "reject") {
    // The digest of the preview on screen: a vote is on what the approver was shown, so no preview,
    // no vote (the buttons are disabled until it has loaded).
    const shown = this.preview?.viewDigest;
    if (this.selectedId !== item.approvalId || shown === undefined) return;
    this.busy = true;
    this.err = "";
    try {
      const r = await client.vote(item.approvalId, decision, shown);
      this.dispatchEvent(
        new CustomEvent("inbox-voted", {
          detail: { approvalId: item.approvalId, status: r.status },
          bubbles: true,
          composed: true,
        })
      );
      // Settled or not, my ballot is in: nothing is left for me on this item.
      this.items = this.items.filter((i) => i.approvalId !== item.approvalId);
      if (this.selectedId === item.approvalId) {
        this.selectedId = "";
        this.preview = undefined;
      }
    } catch (e) {
      // A 409 means what was shown is stale: re-draw it so the next vote is on the CURRENT version
      // (select() clears the error synchronously, so the message is set after it).
      if ((e as { status?: number }).status === 409) void this.select(item);
      this.err = (e as Error).message;
    } finally {
      this.busy = false;
    }
  }

  private canvasData(): CanvasData {
    return { values: this.preview?.samples ?? {}, errors: {}, pending: [], empty: [] };
  }

  render() {
    const sel = this.items.find((i) => i.approvalId === this.selectedId);
    return html`
      <div class="bar"><h3 style="margin:0">${t("Awaiting your approval")}</h3>
        <button title=${t("Re-read approvals and production")} @click=${() => this.load(true)}>${t("↻ refresh")}</button></div>
      ${this.err ? html`<p class="err">${this.err}</p>` : ""}
      ${this.loaded && this.items.length === 0 ? html`<p class="muted">${t("Nothing is waiting for your approval.")}</p>` : ""}
      <div class="grid">
        <div>
          ${this.items.map(
            (
              i
            ) => html`<div class="item ${i.approvalId === this.selectedId ? "active" : ""}" @click=${() => this.select(i)}>
              <div class="t">${i.lineageTitle}</div>
              <div class="s">${t("from {who}", { who: i.creatorName })} · <span class="mono">${shortHash(i.versionHash)}</span> · ${t("{when, time, short}", { when: new Date(i.createdAt) })}</div>
              <div class="s">${t("{approves} of {quorum} approvals", { approves: i.votes.filter((v) => v.decision === "approve").length, quorum: i.quorum })}</div>
            </div>`
          )}
          ${this.next !== undefined ? html`<button @click=${() => this.load(false)}>${t("Load more")}</button>` : ""}
        </div>
        <div>
          ${
            sel
              ? html`
                <div class="bar"><strong>${sel.lineageTitle}</strong> <span class="mono muted">${shortHash(sel.versionHash)}</span></div>
                <preview-canvas .blueprint=${this.preview?.blueprint ?? null} .scope=${sel.approvalId} .data=${this.canvasData()}></preview-canvas>
                <div class="row">
                  <button class="primary" ?disabled=${this.busy || this.preview?.viewDigest === undefined} @click=${() => this.decide(sel, "approve")}>${t("approve")}</button>
                  <button ?disabled=${this.busy || this.preview?.viewDigest === undefined} style="border-color:var(--gx-red);color:var(--gx-red)" @click=${() => this.decide(sel, "reject")}>${t("reject")}</button>
                </div>`
              : this.items.length > 0
                ? html`<p class="muted">${t("Select an approval to review the version.")}</p>`
                : ""
          }
        </div>
      </div>
    `;
  }
}
