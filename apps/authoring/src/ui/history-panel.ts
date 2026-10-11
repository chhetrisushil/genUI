import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { Operation, OperationRecord, ScrubResult } from "../api.js";
import { shortHash, tokens } from "./tokens.js";

export function summarize(op: Operation): string {
  switch (op.type) {
    case "insertNode":
      return t("insert {kind} {id} under {parent}", {
        kind: op.node.kind,
        id: op.node.id,
        parent: op.parentId,
      });
    case "removeNode":
      return t("remove {id}", { id: op.nodeId });
    case "moveNode":
      return t("move {id} → {parent}", { id: op.nodeId, parent: op.newParentId });
    case "setProps":
      // The braces around the key list are literal, so they are ICU-escaped.
      return t("setProps {id} '{'{keys}'}'", {
        id: op.nodeId,
        keys: Object.keys(op.patch).join(", "),
      });
    case "setLabel":
      return t("title {id} → {text}", { id: op.nodeId, text: op.label?.fallback ?? "—" });
    case "setTitle":
      return t("heading {id} → {text}", { id: op.nodeId, text: op.title?.fallback ?? "—" });
    case "setPlacement":
      return t("place {id}", { id: op.nodeId });
    case "bindProvider":
      return t("bind {id} ← {handle}", { id: op.nodeId, handle: op.handle });
    case "unbindProvider":
      return t("unbind {id}", { id: op.nodeId });
    case "remapProvider":
      return t("remap {handle}", { handle: op.handle });
    case "removeProvider":
      return t("remove provider {handle}", { handle: op.handle });
    case "prompt":
      return t('prompt "{text}" ({count, plural, one {# op} other {# ops}})', {
        text: op.text.slice(0, 40),
        count: op.materialized.length,
      });
    default:
      // setRole, bindProjection, declassify*: never sent by this app, but a log may hold one.
      return t("{type} {id}", {
        type: op.type,
        id: "nodeId" in op ? op.nodeId : "handle" in op ? op.handle : "",
      });
  }
}

// The operation log = the event log. Scrub replays it to any barrier — a pure,
// zero-model-invocation fold — and reports whether the reconstruction matches
// the stored content address at that barrier (the determinism self-check).
@customElement("history-panel")
export class HistoryPanel extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .op { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 6px; }
      .op:hover { background: var(--gx-panel-2); }
      .op.at { background: var(--gx-accent-soft); }
      .seq { font-family: ui-monospace, Menlo, monospace; color: var(--gx-text-dim); width: 22px; text-align: end; }
      .desc { flex: 1; min-width: 0; }
      .op button { padding: 2px 6px; font-size: 11px; }
      .banner { padding: 8px 10px; border-radius: 8px; margin-bottom: 8px; font-size: 12px; }
      .ok { background: rgba(63,185,80,0.12); border: 1px solid var(--gx-green); }
      .bad { background: rgba(248,81,73,0.12); border: 1px solid var(--gx-red); }
      .empty { color: var(--gx-text-dim); padding: 8px; }
    `,
  ];

  @property({ attribute: false }) operations: OperationRecord[] = [];
  @property({ attribute: false }) scrub?: ScrubResult;
  /** seq currently being previewed, or undefined when showing live head. */
  @property({ type: Number }) previewSeq?: number;
  constructor() {
    super();
    localized(this);
  }

  private go(uptoSeq: number | undefined) {
    this.dispatchEvent(
      new CustomEvent("scrub", { detail: uptoSeq, bubbles: true, composed: true })
    );
  }

  render() {
    return html`
      ${
        this.scrub
          ? html`<div class="banner ${this.scrub.matchesStored ? "ok" : "bad"}">
            ${
              this.scrub.matchesStored
                ? t(
                    "✓ replay of {count, plural, one {# op} other {# ops}} reproduced the stored version",
                    {
                      count: this.scrub.atSeq + 1,
                    }
                  )
                : t(
                    "✗ replay of {count, plural, one {# op} other {# ops}} did NOT reproduce the stored version",
                    {
                      count: this.scrub.atSeq + 1,
                    }
                  )
            }
            <span class="mono muted">${shortHash(this.scrub.storedVersion)}</span>
            ${t("— zero model invocations")}
          </div>`
          : ""
      }
      <div class="op ${this.previewSeq === undefined ? "at" : ""}">
        <span class="seq">·</span>
        <span class="desc">${t("live head")}</span>
        <button @click=${() => this.go(undefined)}>${t("view")}</button>
      </div>
      ${
        this.operations.length === 0
          ? html`<div class="empty">${t("No operations yet — insert a node to start the log.")}</div>`
          : this.operations.map(
              (r) => html`
              <div class="op ${this.previewSeq === r.seq ? "at" : ""}">
                <span class="seq">${r.seq}</span>
                <span class="desc">${summarize(r.op)}</span>
                <button title=${t("Scrub: replay up to and including this op")} @click=${() => this.go(r.seq)}>${t("⟲ here")}</button>
              </div>
            `
            )
      }
    `;
  }
}
