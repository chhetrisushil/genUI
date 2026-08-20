import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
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
  // Empty means "use the localized default", resolved at render time.
  @state() private name = "";
  @state() private goal = "";
  @state() private split = 50;
  @state() private working = false;
  constructor() {
    super();
    localized(this);
  }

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
          <h2>${t("A/B test this widget")}</h2>
          <div class="sub">
            ${t(
              "Serve two versions of “{widget}” to live traffic and compare a goal. The rest of the dashboard stays identical.",
              { widget: b?.title ?? "" }
            )}
          </div>

          <div class="variants">
            <div class="card a">
              <h3>${t("Variant A (current)")}</h3>
              <div class="ro">${b?.title}</div>
              <div class="ro">${b?.type}</div>
              <div class="ro"><span class="tool">${b?.tool}</span></div>
            </div>
            <div class="card b">
              <h3>${t("Variant B")}</h3>
              <label>${t("Widget type")}</label>
              <select .value=${this.bType} @change=${(e: Event) => (this.bType = (e.target as HTMLSelectElement).value as ComponentType)}>
                ${TYPES.map((type) => html`<option value=${type} ?selected=${type === this.bType}>${type}</option>`)}
              </select>
              <label>${t("Data source (tool)")}</label>
              <select .value=${this.bTool} @change=${(e: Event) => (this.bTool = (e.target as HTMLSelectElement).value)}>
                ${this.catalog.map((tool) => html`<option value=${tool.name} ?selected=${tool.name === this.bTool}>${tool.name}</option>`)}
              </select>
              <label>${t("Params (JSON)")}</label>
              <textarea .value=${this.bParams} @input=${(e: Event) => (this.bParams = (e.target as HTMLTextAreaElement).value)}></textarea>
              <label>${t("Title")}</label>
              <input .value=${this.bTitle} @input=${(e: Event) => (this.bTitle = (e.target as HTMLInputElement).value)} />
            </div>
          </div>

          <div class="two">
            <div><label>${t("Experiment name")}</label><input .value=${this.name || t("Widget A/B")} @input=${(e: Event) => (this.name = (e.target as HTMLInputElement).value)} /></div>
            <div><label>${t("Traffic to B (%)")}</label><input type="number" min="0" max="100" .value=${String(this.split)} @input=${(e: Event) => (this.split = Number((e.target as HTMLInputElement).value))} /></div>
          </div>
          <label>${t("Conversion goal (label for the demo button)")}</label>
          <input .value=${this.goal || t("Interacted with the widget")} @input=${(e: Event) => (this.goal = (e.target as HTMLInputElement).value)} />

          <div class="actions">
            <button @click=${() => this.close()}>${t("Cancel")}</button>
            <button class="primary" ?disabled=${this.working} @click=${() => this.launch()}>${this.working ? t("Building…") : t("Launch A/B test")}</button>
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
      showToast(t("Params must be valid JSON"), true);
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
        // Mirror the placeholders the inputs display, so an untouched form submits
        // what the user actually saw rather than an empty string.
        name: this.name || t("Widget A/B"),
        goal: this.goal || t("Interacted with the widget"),
        split: this.split,
        variant,
      });
      showToast(t("A/B test launched"));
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
