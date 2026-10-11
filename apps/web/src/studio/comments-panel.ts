import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { CommentInfo } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";

// Schema-driven review comments. Comments are keyed by componentId, so the
// panel groups them under the widget's current title even after the layout is
// rearranged. Emits: add-comment {componentId,body}, resolve-comment
// {id,resolved}, delete-comment {id}, focus-widget {componentId}.

@customElement("comments-panel")
export class CommentsPanel extends LitElement {
  @property({ attribute: false }) comments: CommentInfo[] = [];
  @property({ attribute: false }) components: { id: string; title: string }[] = [];
  @property() focusedComponent: string | null = null;
  @state() private draft = "";
  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      width: 300px;
      flex: none;
      border-inline-start: 1px solid var(--gx-border);
      background: var(--gx-panel);
      min-height: 0;
    }
    header {
      padding: 12px 14px;
      border-bottom: 1px solid var(--gx-border);
      font-weight: 600;
      font-size: 13px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .list {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .group-title {
      font-size: 11px;
      color: var(--gx-accent);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      cursor: pointer;
      margin-bottom: 4px;
    }
    .comment {
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 12.5px;
    }
    .comment.resolved {
      opacity: 0.55;
    }
    .who {
      font-weight: 600;
      font-size: 11px;
      color: var(--gx-text-dim);
      display: flex;
      justify-content: space-between;
    }
    .body {
      margin-top: 3px;
      line-height: 1.45;
    }
    .row {
      display: flex;
      gap: 8px;
      margin-top: 5px;
    }
    .row button {
      background: none;
      border: none;
      color: var(--gx-text-dim);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      padding: 0;
    }
    .row button:hover {
      color: var(--gx-text);
    }
    .composer {
      border-top: 1px solid var(--gx-border);
      padding: 10px;
    }
    .target {
      font-size: 11px;
      color: var(--gx-text-dim);
      margin-bottom: 5px;
    }
    textarea {
      width: 100%;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 8px;
      color: var(--gx-text);
      font: inherit;
      font-size: 12.5px;
      padding: 8px;
      resize: none;
      min-height: 46px;
      box-sizing: border-box;
    }
    .send {
      margin-top: 6px;
      width: 100%;
      background: var(--gx-accent);
      color: white;
      border: none;
      border-radius: 8px;
      padding: 7px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    .empty {
      color: var(--gx-text-dim);
      font-size: 12px;
      text-align: center;
      padding: 20px;
    }
    .x {
      background: none;
      border: none;
      color: var(--gx-text-dim);
      cursor: pointer;
      font-size: 14px;
    }
  `;

  render() {
    const titleOf = (cid: string | null) =>
      cid === null
        ? t("General")
        : (this.components.find((c) => c.id === cid)?.title ?? t("(removed widget)"));
    const groups = new Map<string | null, CommentInfo[]>();
    for (const c of this.comments) {
      const key = c.componentId;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(c);
    }
    const focusTitle = this.focusedComponent
      ? (this.components.find((c) => c.id === this.focusedComponent)?.title ?? t("widget"))
      : null;

    return html`
      <header>
        ${t("Comments")}
        <button class="x" @click=${() => this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }))}>✕</button>
      </header>
      <div class="list">
        ${
          this.comments.length === 0
            ? html`<div class="empty">
              ${t("No comments yet. Click a widget, then leave a note — it follows the widget if the layout changes.")}
            </div>`
            : [...groups.entries()].map(
                ([cid, list]) => html`
                <div>
                  <div class="group-title" @click=${() => cid && this.dispatchEvent(new CustomEvent("focus-widget", { detail: cid, bubbles: true, composed: true }))}>
                    📌 ${titleOf(cid)}
                  </div>
                  ${list.map(
                    (c) => html`
                      <div class="comment ${c.resolved ? "resolved" : ""}">
                        <div class="who"><span>${c.authorName}</span><span>${t("{date, date, medium}", { date: new Date(c.createdAt) })}</span></div>
                        <div class="body">${c.body}</div>
                        <div class="row">
                          <button @click=${() => this.dispatchEvent(new CustomEvent("resolve-comment", { detail: { id: c.id, resolved: !c.resolved }, bubbles: true, composed: true }))}>
                            ${c.resolved ? t("Reopen") : t("Resolve")}
                          </button>
                          <button @click=${() => this.dispatchEvent(new CustomEvent("delete-comment", { detail: c.id, bubbles: true, composed: true }))}>${t("Delete")}</button>
                        </div>
                      </div>
                    `
                  )}
                </div>
              `
              )
        }
      </div>
      <div class="composer">
        <div class="target">
          ${
            focusTitle
              ? html`${t("On")} <b>${focusTitle}</b> ·
                  <button
                    class="x"
                    style="font-size:11px"
                    @click=${() => this.dispatchEvent(new CustomEvent("focus-widget", { detail: null, bubbles: true, composed: true }))}
                  >
                    ${t("clear")}
                  </button>`
              : t("General comment (click a widget to pin)")
          }
        </div>
        <textarea
          .value=${this.draft}
          placeholder=${t("Leave a comment…")}
          @input=${(e: Event) => (this.draft = (e.target as HTMLTextAreaElement).value)}
        ></textarea>
        <button class="send" ?disabled=${this.draft.trim().length === 0} @click=${() => this.submit()}>${t("Comment")}</button>
      </div>
    `;
  }

  private submit(): void {
    const body = this.draft.trim();
    if (!body) return;
    this.dispatchEvent(
      new CustomEvent("add-comment", {
        detail: { componentId: this.focusedComponent, body },
        bubbles: true,
        composed: true,
      })
    );
    this.draft = "";
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "comments-panel": CommentsPanel;
  }
}
