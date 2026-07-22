import type { NotificationInfo } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { go } from "./router.js";
import { client } from "./state.js";

// A header notifications bell: shows the unread count and a dropdown of recent
// capability/repair/comment notifications. Fed by the same feed the chat uses —
// GET /api/notifications on mount plus live SSE events — so it works from any
// page, including the home gallery (which has no chat). Opening it marks read.

function describe(n: NotificationInfo): { icon: string; text: string } {
  const p = n.payload as Record<string, unknown>;
  const tool = String(p.tool ?? "");
  switch (n.type) {
    case "tool_discovered":
      return { icon: "🧭", text: `New capability: ${tool}` };
    case "tool_changed":
      return { icon: "🔀", text: `${tool} changed on the backend` };
    case "tool_removed":
      return { icon: "⚠️", text: `${tool} was removed` };
    case "drift_repaired":
      return {
        icon: "🔧",
        text: `Auto-repaired data mapping (${String((p.tools as string[] | undefined)?.join(", ") ?? "")})`,
      };
    case "comment_added":
      return { icon: "💬", text: `New comment from ${String(p.by ?? "someone")}` };
    default:
      return { icon: "•", text: n.type };
  }
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

@customElement("notifications-bell")
export class NotificationsBell extends LitElement {
  @state() private items: NotificationInfo[] = [];
  @state() private unread = 0;
  @state() private open = false;
  private unsub?: () => void;
  private onDocClick = (e: MouseEvent) => {
    if (this.open && !e.composedPath().includes(this)) this.open = false;
  };

  static styles = css`
    :host {
      position: relative;
      display: inline-flex;
    }
    .bell {
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 9px;
      width: 34px;
      height: 32px;
      cursor: pointer;
      font-size: 15px;
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .bell:hover {
      border-color: var(--gx-accent);
    }
    .badge {
      position: absolute;
      top: -6px;
      right: -6px;
      background: #f87171;
      color: #fff;
      font-size: 10px;
      font-weight: 700;
      min-width: 16px;
      height: 16px;
      border-radius: 999px;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0 4px;
      box-sizing: border-box;
    }
    .panel {
      position: absolute;
      top: 40px;
      right: 0;
      width: 320px;
      max-height: 400px;
      overflow-y: auto;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: 10px;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
      z-index: 200;
    }
    .head {
      padding: 10px 14px;
      border-bottom: 1px solid var(--gx-border);
      font-weight: 600;
      font-size: 13px;
    }
    .item {
      display: flex;
      gap: 10px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--gx-grid);
      font-size: 12.5px;
      align-items: center;
    }
    .item.clickable {
      cursor: pointer;
    }
    .item.clickable:hover {
      background: var(--gx-panel-2);
    }
    .go {
      color: var(--gx-text-dim);
      flex: none;
    }
    .item.clickable:hover .go {
      color: var(--gx-accent);
    }
    .item.unread {
      background: rgba(99, 102, 241, 0.06);
    }
    .icon {
      flex: none;
    }
    .body {
      flex: 1;
      min-width: 0;
    }
    .time {
      color: var(--gx-text-dim);
      font-size: 11px;
      margin-top: 2px;
    }
    .empty {
      padding: 24px 14px;
      text-align: center;
      color: var(--gx-text-dim);
      font-size: 12.5px;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
    this.unsub = client.onEvent((e) => {
      if (e.kind === "notification") {
        this.items = [e.notification, ...this.items];
        if (!this.open) this.unread += 1;
      }
    });
    document.addEventListener("click", this.onDocClick, true);
  }

  disconnectedCallback(): void {
    this.unsub?.();
    document.removeEventListener("click", this.onDocClick, true);
    super.disconnectedCallback();
  }

  private async load(): Promise<void> {
    try {
      const { notifications } = await client.listNotifications();
      this.items = notifications;
      this.unread = notifications.filter((n) => !n.read).length;
    } catch {
      /* not logged in yet */
    }
  }

  private toggle(): void {
    this.open = !this.open;
    if (this.open && this.unread > 0) {
      this.unread = 0;
      void client.markNotificationsRead().catch(() => {});
    }
  }

  private dashOf(n: NotificationInfo): string | undefined {
    const id = (n.payload as { dashboardId?: string }).dashboardId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  }

  private onItem(n: NotificationInfo): void {
    const dashId = this.dashOf(n);
    if (!dashId) return; // capability notifications aren't tied to a dashboard
    this.open = false;
    go(`/d/${dashId}`);
  }

  render() {
    return html`
      <button class="bell" title="Notifications" @click=${() => this.toggle()}>
        🔔${this.unread > 0 ? html`<span class="badge">${this.unread > 9 ? "9+" : this.unread}</span>` : nothing}
      </button>
      ${
        this.open
          ? html`<div class="panel">
            <div class="head">Notifications</div>
            ${
              this.items.length === 0
                ? html`<div class="empty">No notifications yet. You'll hear about new backend capabilities and auto-repairs here.</div>`
                : this.items.slice(0, 30).map((n) => {
                    const d = describe(n);
                    const clickable = this.dashOf(n) !== undefined;
                    return html`<div
                    class="item ${n.read ? "" : "unread"} ${clickable ? "clickable" : ""}"
                    title=${clickable ? "Open dashboard" : ""}
                    @click=${() => this.onItem(n)}
                  >
                    <span class="icon">${d.icon}</span>
                    <div class="body">
                      <div>${d.text}</div>
                      <div class="time">${ago(n.createdAt)}</div>
                    </div>
                    ${clickable ? html`<span class="go">→</span>` : nothing}
                  </div>`;
                  })
            }
          </div>`
          : nothing
      }
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "notifications-bell": NotificationsBell;
  }
}
