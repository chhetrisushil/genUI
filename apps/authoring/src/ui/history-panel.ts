import type { Operation } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { OperationRecord, ScrubResult } from "../api.js";
import { shortHash, tokens } from "./tokens.js";

function summarize(op: Operation): string {
  switch (op.type) {
    case "insertNode":
      return `insert ${op.node.kind} ${op.node.id} under ${op.parentId}`;
    case "removeNode":
      return `remove ${op.nodeId}`;
    case "moveNode":
      return `move ${op.nodeId} → ${op.newParentId}`;
    case "setProps":
      return `setProps ${op.nodeId} {${Object.keys(op.patch).join(", ")}}`;
    case "bindProvider":
      return `bind ${op.nodeId} ← ${op.opaqueHandle}`;
    case "remapProvider":
      return `remap ${op.opaqueHandle}`;
    case "prompt":
      return `prompt "${op.text.slice(0, 40)}" (${op.materialized.length} ops)`;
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
      .seq { font-family: ui-monospace, Menlo, monospace; color: var(--gx-text-dim); width: 22px; text-align: right; }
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
            ${this.scrub.matchesStored ? "✓" : "✗"} replay of ${this.scrub.atSeq + 1} op(s) ${this.scrub.matchesStored ? "reproduced" : "did NOT reproduce"} the stored version
            <span class="mono muted">${shortHash(this.scrub.storedVersion)}</span> — zero model invocations
          </div>`
          : ""
      }
      <div class="op ${this.previewSeq === undefined ? "at" : ""}">
        <span class="seq">·</span>
        <span class="desc">live head</span>
        <button @click=${() => this.go(undefined)}>view</button>
      </div>
      ${
        this.operations.length === 0
          ? html`<div class="empty">No operations yet — insert a node to start the log.</div>`
          : this.operations.map(
              (r) => html`
              <div class="op ${this.previewSeq === r.seq ? "at" : ""}">
                <span class="seq">${r.seq}</span>
                <span class="desc">${summarize(r.op)}</span>
                <button title="Scrub: replay up to and including this op" @click=${() => this.go(r.seq)}>⟲ here</button>
              </div>
            `
            )
      }
    `;
  }
}
