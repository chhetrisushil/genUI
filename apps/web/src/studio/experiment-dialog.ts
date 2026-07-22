import type { CheckpointDetail, ExperimentResults, ExperimentSummary } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { client, showToast } from "../state.js";

// Native A/B testing (Flow 2 §3.2): push two checkpoints as variants A/B, then
// watch conversion results. Emits `close`.

@customElement("experiment-dialog")
export class ExperimentDialog extends LitElement {
  @property() dashboardId = "";
  @property({ attribute: false }) checkpoints: CheckpointDetail[] = [];
  @state() private experiments: ExperimentSummary[] = [];
  @state() private results = new Map<string, ExperimentResults>();
  @state() private creating = false;
  @state() private name = "Layout experiment";
  @state() private goal = "Primary action clicked";
  @state() private split = 50;
  @state() private variantA = "";
  @state() private variantB = "";

  static styles = css`
    .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 60; }
    .dialog { background: var(--gx-panel); border: 1px solid var(--gx-border); border-radius: 14px; width: min(680px, 92vw); max-height: 88vh; overflow-y: auto; padding: 22px; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    h2 { font-size: 16px; margin: 0 0 4px; }
    .sub { color: var(--gx-text-dim); font-size: 12px; margin-bottom: 16px; }
    label { display: block; font-size: 11px; color: var(--gx-text-dim); margin: 10px 0 4px; }
    input, select { width: 100%; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 7px 9px; font: inherit; font-size: 13px; box-sizing: border-box; }
    .two { display: flex; gap: 10px; } .two > div { flex: 1; }
    button { font: inherit; border-radius: 8px; padding: 8px 14px; cursor: pointer; border: 1px solid var(--gx-border); background: var(--gx-panel-2); color: var(--gx-text); }
    button.primary { background: var(--gx-accent); border-color: var(--gx-accent); color: #fff; font-weight: 600; }
    .exp { border: 1px solid var(--gx-border); border-radius: 10px; padding: 12px; margin-top: 10px; }
    .exp h3 { margin: 0 0 8px; font-size: 13px; display: flex; justify-content: space-between; align-items: center; }
    .bars { display: flex; flex-direction: column; gap: 8px; }
    .variant { font-size: 12px; }
    .track { height: 22px; background: var(--gx-panel-2); border-radius: 5px; overflow: hidden; position: relative; }
    .fill { height: 100%; border-radius: 5px; }
    .fill.a { background: #818cf8; } .fill.b { background: #34d399; }
    .vlabel { display: flex; justify-content: space-between; font-size: 11px; margin-bottom: 2px; color: var(--gx-text-dim); }
    .lift { font-size: 12px; margin-top: 8px; }
    .win { color: #34d399; font-weight: 600; }
    .serve { font-size: 11px; color: var(--gx-accent); cursor: pointer; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
    .divider { border: none; border-top: 1px solid var(--gx-border); margin: 18px 0; }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    const generates = this.checkpoints.filter(
      (c) =>
        c.kind === "generate" || c.kind === "prompt" || c.kind === "remap" || c.kind === "visual"
    );
    this.variantA = this.checkpoints[0]?.id ?? "";
    this.variantB = this.checkpoints[this.checkpoints.length - 1]?.id ?? "";
    void generates;
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const { experiments } = await client.listExperiments(this.dashboardId);
    this.experiments = experiments;
    for (const e of experiments) {
      try {
        this.results.set(e.id, await client.experimentResults(e.id));
      } catch {
        /* ignore */
      }
    }
    this.requestUpdate();
  }

  render() {
    return html`
      <div class="backdrop" @click=${(e: Event) => {
        if (e.target === e.currentTarget) this.close();
      }}>
        <div class="dialog">
          <h2>A/B experiments</h2>
          <div class="sub">Serve two blueprint versions to live traffic and compare a conversion goal.</div>

          <div class="two">
            <div><label>Variant A (checkpoint)</label>${this.ckptSelect(this.variantA, (v) => (this.variantA = v))}</div>
            <div><label>Variant B (checkpoint)</label>${this.ckptSelect(this.variantB, (v) => (this.variantB = v))}</div>
          </div>
          <div class="two">
            <div><label>Name</label><input .value=${this.name} @input=${(e: Event) => (this.name = (e.target as HTMLInputElement).value)} /></div>
            <div><label>Traffic to B (%)</label><input type="number" min="0" max="100" .value=${String(this.split)} @input=${(e: Event) => (this.split = Number((e.target as HTMLInputElement).value))} /></div>
          </div>
          <label>Conversion goal (label for the demo button)</label>
          <input .value=${this.goal} @input=${(e: Event) => (this.goal = (e.target as HTMLInputElement).value)} />
          <div class="actions">
            <button class="primary" ?disabled=${this.creating || this.variantA === this.variantB} @click=${() => this.create()}>Launch experiment</button>
          </div>

          ${this.experiments.length > 0 ? html`<hr class="divider" />` : nothing}
          ${this.experiments.map((e) => this.renderExperiment(e))}

          <div class="actions"><button @click=${() => this.close()}>Close</button></div>
        </div>
      </div>
    `;
  }

  private ckptSelect(value: string, onChange: (v: string) => void) {
    return html`<select .value=${value} @change=${(e: Event) => onChange((e.target as HTMLSelectElement).value)}>
      ${this.checkpoints.map((c) => html`<option value=${c.id} ?selected=${c.id === value}>v${c.seq} · ${c.kind} · ${c.label.slice(0, 30)}</option>`)}
    </select>`;
  }

  private renderExperiment(e: ExperimentSummary) {
    const r = this.results.get(e.id);
    const max = Math.max(0.0001, ...(r?.variants.map((v) => v.rate) ?? [0]));
    return html`
      <div class="exp">
        <h3>
          ${e.name}
          <span class="serve" @click=${() => {
            location.hash = `/x/${e.id}`;
          }}>open live view ↗</span>
        </h3>
        ${
          r
            ? html`<div class="bars">
                ${r.variants.map(
                  (v) => html`<div class="variant">
                    <div class="vlabel"><span>Variant ${v.variant}${r.leader === v.variant ? html` <span class="win">▲ leader</span>` : ""}</span><span>${v.conversions}/${v.exposures} · ${(v.rate * 100).toFixed(1)}%</span></div>
                    <div class="track"><div class="fill ${v.variant.toLowerCase()}" style="width:${(v.rate / max) * 100}%"></div></div>
                  </div>`
                )}
              </div>
              <div class="lift">${r.liftPct == null ? "Awaiting data…" : html`B vs A lift: <b class=${r.liftPct >= 0 ? "win" : ""}>${r.liftPct >= 0 ? "+" : ""}${r.liftPct}%</b>`}</div>`
            : html`<div class="sub">no data yet</div>`
        }
      </div>
    `;
  }

  private async create(): Promise<void> {
    this.creating = true;
    try {
      await client.createExperiment(this.dashboardId, {
        name: this.name,
        goal: this.goal,
        split: this.split,
        variantACheckpointId: this.variantA,
        variantBCheckpointId: this.variantB,
      });
      showToast("Experiment launched");
      await this.refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.creating = false;
    }
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "experiment-dialog": ExperimentDialog;
  }
}
