import type {
  AuthoringBinding,
  ComponentType,
  ToolCatalogEntry,
  WidgetVariant,
} from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, showToast } from "../state.js";

// Widget-level A/B test (Flow 2): test two variants of ONE widget. Variant A is
// the widget as-is; Variant B changes its widget type, data source, and/or
// title. The server builds B as a detached checkpoint and reuses the whole
// experiment pipeline. Emits `close`.

const TYPES: ComponentType[] = [
  "timeseries_chart",
  "bar_chart",
  "metric_card",
  "data_table",
  "status_card",
];

@customElement("widget-experiment-dialog")
export class WidgetExperimentDialog extends LitElement {
  @property() dashboardId = "";
  @property({ attribute: false }) binding!: AuthoringBinding;
  @property({ attribute: false }) catalog: ToolCatalogEntry[] = [];
  @state() private bType: ComponentType = "data_table";
  @state() private bTool = "";
  @state() private bParams = "";
  @state() private bTitle = "";
  @state() private name = "Widget A/B";
  @state() private goal = "Interacted with the widget";
  @state() private split = 50;
  @state() private working = false;

  static styles = css`
    .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 60; }
    .dialog { background: var(--gx-panel); border: 1px solid var(--gx-border); border-radius: 14px; width: min(560px, 94vw); max-height: 90vh; overflow-y: auto; padding: 22px; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    h2 { font-size: 16px; margin: 0 0 2px; }
    .sub { color: var(--gx-text-dim); font-size: 12px; margin-bottom: 14px; }
    .variants { display: flex; gap: 12px; margin-bottom: 8px; }
    .card { flex: 1; border: 1px solid var(--gx-border); border-radius: 10px; padding: 12px; }
    .card.a { opacity: .8; }
    .card h3 { margin: 0 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; }
    .card.a h3 { color: #a5b4fc; }
    .card.b h3 { color: #6ee7b7; }
    label { display: block; font-size: 11px; color: var(--gx-text-dim); margin: 8px 0 3px; }
    input, select, textarea { width: 100%; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 7px; padding: 6px 8px; font: inherit; font-size: 12.5px; box-sizing: border-box; }
    textarea { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; min-height: 46px; resize: vertical; }
    .ro { color: var(--gx-text); font-size: 12.5px; padding: 5px 0; }
    .ro .tool { font-family: ui-monospace, Menlo, monospace; color: var(--gx-accent); }
    .two { display: flex; gap: 10px; } .two > div { flex: 1; }
    .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 16px; }
    button { font: inherit; border-radius: 8px; padding: 8px 14px; cursor: pointer; border: 1px solid var(--gx-border); background: var(--gx-panel-2); color: var(--gx-text); }
    button.primary { background: var(--gx-accent); border-color: var(--gx-accent); color: #fff; font-weight: 600; }
    button:disabled { opacity: .5; cursor: default; }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this.bType = (this.binding?.type as ComponentType) ?? "data_table";
    this.bTool = this.binding?.tool ?? this.catalog[0]?.name ?? "";
    this.bParams = JSON.stringify(this.binding?.params ?? {}, null, 1);
    this.bTitle = this.binding?.title ?? "";
  }

  render() {
    const b = this.binding;
    return html`
      <div class="backdrop" @click=${(e: Event) => {
        if (e.target === e.currentTarget) this.close();
      }}>
        <div class="dialog">
          <h2>A/B test this widget</h2>
          <div class="sub">Serve two versions of “${b?.title}” to live traffic and compare a goal. The rest of the dashboard stays identical.</div>

          <div class="variants">
            <div class="card a">
              <h3>Variant A (current)</h3>
              <div class="ro">${b?.title}</div>
              <div class="ro">${b?.type}</div>
              <div class="ro"><span class="tool">${b?.tool}</span></div>
            </div>
            <div class="card b">
              <h3>Variant B</h3>
              <label>Widget type</label>
              <select .value=${this.bType} @change=${(e: Event) => (this.bType = (e.target as HTMLSelectElement).value as ComponentType)}>
                ${TYPES.map((t) => html`<option value=${t} ?selected=${t === this.bType}>${t}</option>`)}
              </select>
              <label>Data source (tool)</label>
              <select .value=${this.bTool} @change=${(e: Event) => (this.bTool = (e.target as HTMLSelectElement).value)}>
                ${this.catalog.map((t) => html`<option value=${t.name} ?selected=${t.name === this.bTool}>${t.name}</option>`)}
              </select>
              <label>Params (JSON)</label>
              <textarea .value=${this.bParams} @input=${(e: Event) => (this.bParams = (e.target as HTMLTextAreaElement).value)}></textarea>
              <label>Title</label>
              <input .value=${this.bTitle} @input=${(e: Event) => (this.bTitle = (e.target as HTMLInputElement).value)} />
            </div>
          </div>

          <div class="two">
            <div><label>Experiment name</label><input .value=${this.name} @input=${(e: Event) => (this.name = (e.target as HTMLInputElement).value)} /></div>
            <div><label>Traffic to B (%)</label><input type="number" min="0" max="100" .value=${String(this.split)} @input=${(e: Event) => (this.split = Number((e.target as HTMLInputElement).value))} /></div>
          </div>
          <label>Conversion goal (label for the demo button)</label>
          <input .value=${this.goal} @input=${(e: Event) => (this.goal = (e.target as HTMLInputElement).value)} />

          <div class="actions">
            <button @click=${() => this.close()}>Cancel</button>
            <button class="primary" ?disabled=${this.working} @click=${() => this.launch()}>${this.working ? "Building…" : "Launch A/B test"}</button>
          </div>
        </div>
      </div>
    `;
  }

  private async launch(): Promise<void> {
    let params: Record<string, unknown>;
    try {
      params = this.bParams.trim() ? JSON.parse(this.bParams) : {};
    } catch {
      showToast("Params must be valid JSON", true);
      return;
    }
    const variant: WidgetVariant = {
      type: this.bType,
      tool: this.bTool,
      params,
      title: this.bTitle,
    };
    this.working = true;
    try {
      const exp = await client.createWidgetExperiment(this.dashboardId, {
        componentId: this.binding.componentId,
        name: this.name,
        goal: this.goal,
        split: this.split,
        variant,
      });
      showToast("A/B test launched");
      this.close();
      go(`/x/${exp.id}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.working = false;
    }
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "widget-experiment-dialog": WidgetExperimentDialog;
  }
}
