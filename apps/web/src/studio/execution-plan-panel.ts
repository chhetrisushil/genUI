import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { AuthoringBinding, AuthoringView } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";

// ── Execution-plan panel ─────────────────────────────────────────────────────
// Visualizes the deterministic execution plan behind a dashboard: the DAG that
// hydrates it with zero LLM. Nodes are grouped into topological WAVES (what runs
// in parallel), each node showing its tool + params, schema pin, reshape mode
// (built-in vs LLM-authored script), priority, opaque handle, and dependencies.

const TYPE_ICON: Record<string, string> = {
  timeseries_chart: "📈",
  bar_chart: "📊",
  metric_card: "🔢",
  data_table: "▦",
  status_card: "🚦",
};

function computeWaves(nodes: AuthoringBinding[]): AuthoringBinding[][] {
  const ids = new Set(nodes.map((n) => n.componentId));
  const placed = new Set<string>();
  const waves: AuthoringBinding[][] = [];
  let remaining = [...nodes];
  while (remaining.length > 0) {
    const wave = remaining.filter((n) => n.dependsOn.every((d) => placed.has(d) || !ids.has(d)));
    if (wave.length === 0) {
      waves.push(remaining);
      break;
    }
    waves.push(wave);
    for (const n of wave) placed.add(n.componentId);
    remaining = remaining.filter((n) => !placed.has(n.componentId));
  }
  return waves;
}

@customElement("execution-plan-panel")
export class ExecutionPlanPanel extends LitElement {
  @property({ attribute: false }) view: AuthoringView | null = null;
  @state() private expanded: string | null = null;
  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.6); display: flex; align-items: center; justify-content: center; z-index: 60; }
    .dialog { background: var(--gx-bg); border: 1px solid var(--gx-border); border-radius: 14px; width: min(1080px, 94vw); height: min(760px, 92vh); display: flex; flex-direction: column; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    header { padding: 16px 20px; border-bottom: 1px solid var(--gx-border); display: flex; align-items: center; gap: 12px; }
    h2 { font-size: 16px; margin: 0; }
    .sub { color: var(--gx-text-dim); font-size: 12px; }
    .spacer { flex: 1; }
    .x { background: none; border: none; color: var(--gx-text-dim); font-size: 16px; cursor: pointer; }
    .legend { display: flex; gap: 14px; font-size: 11px; color: var(--gx-text-dim); padding: 8px 20px; border-bottom: 1px solid var(--gx-border); flex-wrap: wrap; }
    .legend b { color: var(--gx-text); font-weight: 600; }
    .chip { border-radius: 4px; padding: 1px 6px; font-size: 10px; font-weight: 600; }
    .builtin { background: rgba(52,211,153,.14); color: #34d399; }
    .script { background: rgba(251,191,36,.14); color: #fbbf24; }
    .p0 { background: rgba(99,102,241,.18); color: #a5b4fc; }
    .p1 { background: rgba(139,148,158,.15); color: var(--gx-text-dim); }
    .p2 { background: rgba(139,148,158,.1); color: var(--gx-text-dim); }
    .flow { flex: 1; overflow: auto; padding: 18px 20px; }
    .waves { display: flex; gap: 18px; align-items: flex-start; min-width: min-content; }
    .wave { flex: none; width: 300px; }
    .wave-head { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--gx-accent); margin-bottom: 10px; display: flex; align-items: center; gap: 8px; }
    .wave-head .n { background: var(--gx-accent-soft); border-radius: 999px; padding: 1px 8px; }
    .arrow { align-self: center; color: var(--gx-text-dim); font-size: 22px; flex: none; padding-top: 40px; }
    .node { background: var(--gx-panel); border: 1px solid var(--gx-border); border-radius: 10px; padding: 11px 12px; margin-bottom: 12px; cursor: pointer; }
    .node:hover { border-color: var(--gx-accent); }
    .node .top { display: flex; align-items: center; gap: 7px; }
    .node .title { font-weight: 600; font-size: 13px; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .handle { font-family: ui-monospace, Menlo, monospace; font-size: 10px; color: var(--gx-text-dim); }
    .tool { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; color: var(--gx-accent); margin: 7px 0 4px; }
    .meta { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
    .dep { font-size: 10px; color: var(--gx-text-dim); }
    .dep b { color: #fbbf24; }
    pre { margin: 8px 0 0; background: var(--gx-panel-2); border-radius: 6px; padding: 8px; font-family: ui-monospace, Menlo, monospace; font-size: 10.5px; line-height: 1.5; overflow-x: auto; color: var(--gx-text); white-space: pre-wrap; word-break: break-word; }
    .pin { font-size: 10px; color: var(--gx-text-dim); font-family: ui-monospace, Menlo, monospace; margin-top: 5px; }
    .empty { color: var(--gx-text-dim); padding: 40px; text-align: center; }
  `;

  render() {
    const nodes = this.view?.components ?? [];
    const waves = computeWaves(nodes);
    return html`
      <div class="backdrop" @click=${(e: Event) => {
        if (e.target === e.currentTarget) this.close();
      }}>
        <div class="dialog">
          <header>
            <h2>${t("Execution plan")}</h2>
            <span class="sub">${t("the deterministic graph that hydrates this dashboard — no LLM")}</span>
            <span class="spacer"></span>
            <button class="x" @click=${() => this.close()}>✕</button>
          </header>
          <div class="legend">
            <span><span class="chip builtin">${t("built-in")}</span> ${t("runtime reshaper (no code)")}</span>
            <span><span class="chip script">${t("script")}</span> ${t("LLM-authored, sandboxed")}</span>
            <span><span class="chip p0">P0</span>/<span class="chip p1">P1</span>/<span class="chip p2">P2</span> ${t("hydration priority")}</span>
            <span><b>${t("Wave N")}</b> ${t("= runs in parallel after prior waves")}</span>
          </div>
          <div class="flow">
            ${
              nodes.length === 0
                ? html`<div class="empty">${t("No execution plan (empty dashboard).")}</div>`
                : html`<div class="waves">
                  ${waves.map(
                    (wave, i) => html`
                      ${i > 0 ? html`<div class="arrow">→</div>` : nothing}
                      <div class="wave">
                        <div class="wave-head">
                          <span class="n">${t("Wave {n}", { n: i + 1 })}</span>
                          ${t("{count, plural, one {# node} other {# nodes}}", { count: wave.length })}
                        </div>
                        ${wave.map((n) => this.renderNode(n))}
                      </div>
                    `
                  )}
                </div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  private renderNode(n: AuthoringBinding) {
    const open = this.expanded === n.componentId;
    return html`
      <div class="node" @click=${() => (this.expanded = open ? null : n.componentId)}>
        <div class="top">
          <span>${TYPE_ICON[n.type] ?? "◻"}</span>
          <span class="title">${n.title}</span>
          <span class="handle">${n.outputHandle}</span>
        </div>
        <div class="tool">${n.tool || "(no tool)"}</div>
        <div class="meta">
          <span class="chip ${n.reshape}">${n.reshape === "builtin" ? "built-in" : "script"}</span>
          <span class="chip ${n.priority.toLowerCase()}">${n.priority}</span>
          <span class="chip" style="background:var(--gx-panel-2);color:var(--gx-text-dim)">${n.requiredShape}</span>
        </div>
        ${
          n.dependsOn.length > 0
            ? html`<div class="dep" style="margin-top:6px">depends on <b>${n.dependsOn.join(", ")}</b></div>`
            : nothing
        }
        ${
          open
            ? html`
              <pre>params ${JSON.stringify(n.params, null, 1)}</pre>
              ${n.reshape === "script" ? html`<pre>reshape ${n.reshapeScript}</pre>` : html`<div class="pin">reshape: built-in mapping for ${n.tool} → ${n.type}</div>`}
              <div class="pin">schema pin: ${n.expectedSchemaHash || "(none)"}</div>
            `
            : nothing
        }
      </div>
    `;
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "execution-plan-panel": ExecutionPlanPanel;
  }
}
