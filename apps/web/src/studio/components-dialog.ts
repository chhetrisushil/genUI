import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { UserComponentDataShape, UserComponentInfo, UserComponentInput } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { client, showToast } from "../state.js";

// Owner authoring UI for the "bring your own component" catalogue: list, create,
// and delete user components the agent then composes with (owner-scoped). A
// declarative component is an A2UI view tree (drawn by loom-ui's lu-a2ui-view); a code
// component is a `(root, data, emit)` body run in the null-origin sandbox. Emits
// `close`.

const DATA_SHAPES: UserComponentDataShape[] = [
  "",
  "metric",
  "timeseries",
  "table",
  "bars",
  "status",
];

const DEFAULT_VIEW = `{
  "nodes": [
    { "id": "root", "component": "Column", "children": ["label", "value"] },
    { "id": "label", "component": "Text", "text": "Value" },
    { "id": "value", "component": "Text", "text": { "path": "/value" } }
  ]
}`;

const DEFAULT_CODE = `// root: element to render into · data: the widget data · emit(action, ctx)
const v = document.createElement('div');
v.style.cssText = 'font:600 28px system-ui; padding:12px; color:#e6edf3';
v.textContent = (data && data.value != null) ? String(data.value) : '—';
root.appendChild(v);`;

@customElement("components-dialog")
export class ComponentsDialog extends LitElement {
  @state() private components: UserComponentInfo[] = [];
  @state() private loading = true;
  @state() private saving = false;

  // form
  @state() private type = "";
  @state() private compTitle = "";
  @state() private goodFor = "";
  @state() private dataShape: UserComponentDataShape = "";
  @state() private w = 3;
  @state() private h = 3;
  @state() private renderKind: "declarative" | "code" = "declarative";
  @state() private viewJson = DEFAULT_VIEW;
  @state() private code = DEFAULT_CODE;

  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 60; }
    .dialog { background: var(--gx-panel); border: 1px solid var(--gx-border); border-radius: 14px; width: min(760px, 94vw); height: min(720px, 92vh); display: flex; flex-direction: column; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    header { padding: 16px 20px; border-bottom: 1px solid var(--gx-border); display: flex; align-items: center; gap: 12px; }
    h2 { font-size: 16px; margin: 0; }
    .sub { font-size: 12px; color: var(--gx-text-dim); }
    .spacer { flex: 1; }
    .body { flex: 1; overflow-y: auto; padding: 16px 20px; display: flex; flex-direction: column; gap: 18px; }
    .list { display: flex; flex-direction: column; gap: 6px; }
    .row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; background: var(--gx-panel-2); border: 1px solid var(--gx-border); border-radius: 8px; }
    .row .name { font-weight: 600; font-family: ui-monospace, Menlo, monospace; font-size: 13px; }
    .row .kind { font-size: 10px; letter-spacing: .05em; text-transform: uppercase; color: var(--gx-text-dim); border: 1px solid var(--gx-border); border-radius: 4px; padding: 1px 5px; }
    .row .desc { color: var(--gx-text-dim); font-size: 12px; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .empty { color: var(--gx-text-dim); font-size: 13px; }
    .form { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 14px; }
    .form .full { grid-column: 1 / -1; }
    label { display: block; font-size: 11px; color: var(--gx-text-dim); margin: 0 0 3px; }
    input, select, textarea { width: 100%; box-sizing: border-box; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 6px; padding: 7px 9px; font: inherit; font-size: 13px; }
    textarea { font-family: ui-monospace, Menlo, monospace; font-size: 12px; min-height: 150px; resize: vertical; }
    .seg { display: inline-flex; border: 1px solid var(--gx-border); border-radius: 8px; overflow: hidden; }
    .seg button { background: var(--gx-panel-2); border: none; color: var(--gx-text-dim); font: inherit; font-size: 12px; padding: 6px 12px; cursor: pointer; }
    .seg button.on { background: var(--gx-accent); color: #fff; }
    button.btn { background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 12px; cursor: pointer; }
    button.primary { background: var(--gx-accent); border-color: var(--gx-accent); color: #fff; font-weight: 600; }
    button.icon { background: none; border: none; color: var(--gx-text-dim); cursor: pointer; font-size: 14px; }
    footer { padding: 12px 20px; border-top: 1px solid var(--gx-border); display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
    h3 { font-size: 13px; margin: 0 0 2px; }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    this.loading = true;
    try {
      const { components } = await client.listComponents();
      this.components = components;
    } catch (e) {
      showToast(t("Couldn't load components: {reason}", { reason: (e as Error).message }), true);
    } finally {
      this.loading = false;
    }
  }

  render() {
    return html`
      <div class="backdrop" @click=${(e: Event) => {
        if (e.target === e.currentTarget) this.close();
      }}>
        <div class="dialog">
          <header>
            <div>
              <h2>${t("Your components")}</h2>
              <div class="sub">${t("Register a component; the assistant builds UI with it in your dashboards.")}</div>
            </div>
            <span class="spacer"></span>
            <button class="btn" @click=${() => this.close()}>${t("Close")}</button>
          </header>
          <div class="body">
            <div>
              <h3>${t("Registered ({count})", { count: this.components.length })}</h3>
              ${
                this.loading
                  ? html`<div class="empty">${t("Loading…")}</div>`
                  : this.components.length === 0
                    ? html`<div class="empty">${t("None yet — define one below.")}</div>`
                    : html`<div class="list">
                        ${this.components.map(
                          (c) => html`<div class="row">
                            <span class="name">${c.type}</span>
                            <span class="kind">${c.render.kind}</span>
                            <span class="desc">${c.goodFor}</span>
                            <button class="icon" title=${t("Delete")} @click=${() => this.deleteComp(c.type)}>✕</button>
                          </div>`
                        )}
                      </div>`
              }
            </div>

            <div>
              <h3>${t("New component")}</h3>
              <div class="form">
                <div>
                  <label>${t("Type (lower_snake_case)")}</label>
                  <input .value=${this.type} @input=${(e: Event) => (this.type = (e.target as HTMLInputElement).value)} placeholder="fancy_gauge" />
                </div>
                <div>
                  <label>${t("Title (optional)")}</label>
                  <input .value=${this.compTitle} @input=${(e: Event) => (this.compTitle = (e.target as HTMLInputElement).value)} placeholder=${t("Fancy Gauge")} />
                </div>
                <div class="full">
                  <label>${t("When should the assistant use it?")}</label>
                  <input .value=${this.goodFor} @input=${(e: Event) => (this.goodFor = (e.target as HTMLInputElement).value)} placeholder=${t("a radial gauge for a single 0-100 metric")} />
                </div>
                <div>
                  <label>${t("Data shape")}</label>
                  <select @change=${(e: Event) => (this.dataShape = (e.target as HTMLSelectElement).value as UserComponentDataShape)}>
                    ${DATA_SHAPES.map(
                      (s) =>
                        html`<option value=${s} ?selected=${s === this.dataShape}>${s === "" ? t("static (no data)") : s}</option>`
                    )}
                  </select>
                </div>
                <div>
                  <label>${t("Default size (w × h, of 12)")}</label>
                  <div style="display:flex; gap:8px;">
                    <input type="number" min="2" max="12" .value=${String(this.w)} @input=${(e: Event) => (this.w = Number((e.target as HTMLInputElement).value))} />
                    <input type="number" min="1" max="12" .value=${String(this.h)} @input=${(e: Event) => (this.h = Number((e.target as HTMLInputElement).value))} />
                  </div>
                </div>
                <div class="full">
                  <label>${t("Renderer")}</label>
                  <div class="seg">
                    <button class=${this.renderKind === "declarative" ? "on" : ""} @click=${() => (this.renderKind = "declarative")}>${t("Declarative (A2UI)")}</button>
                    <button class=${this.renderKind === "code" ? "on" : ""} @click=${() => (this.renderKind = "code")}>${t("Custom code (sandboxed)")}</button>
                  </div>
                </div>
                ${
                  this.renderKind === "declarative"
                    ? html`<div class="full">
                        <label>
                          ${t(
                            "A2UI view (JSON) — bindings read the data model by JSON Pointer, e.g. '{' \"path\": \"/value\" '}'"
                          )}
                        </label>
                        <textarea .value=${this.viewJson} @input=${(e: Event) => (this.viewJson = (e.target as HTMLTextAreaElement).value)}></textarea>
                      </div>`
                    : html`<div class="full">
                        <label>${t("Render code — runs in a null-origin sandbox: (root, data, emit)")}</label>
                        <textarea .value=${this.code} @input=${(e: Event) => (this.code = (e.target as HTMLTextAreaElement).value)}></textarea>
                      </div>`
                }
              </div>
            </div>
          </div>
          <footer>
            <span class="spacer"></span>
            <button class="btn primary" ?disabled=${this.saving} @click=${() => this.create()}>${this.saving ? t("Saving…") : t("Register component")}</button>
          </footer>
        </div>
      </div>
    `;
  }

  private buildInput(): UserComponentInput | null {
    const type = this.type.trim();
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(type)) {
      showToast(t("Type must be lower_snake_case (2–40 chars)"), true);
      return null;
    }
    if (this.goodFor.trim().length === 0) {
      showToast(t("Describe when to use the component"), true);
      return null;
    }
    let render: UserComponentInput["render"];
    if (this.renderKind === "declarative") {
      try {
        const view = JSON.parse(this.viewJson);
        if (!view || !Array.isArray(view.nodes)) throw new Error("view needs a nodes array");
        render = { kind: "declarative", view };
      } catch (e) {
        showToast(t("Invalid A2UI view JSON: {reason}", { reason: (e as Error).message }), true);
        return null;
      }
    } else {
      if (this.code.trim().length === 0) {
        showToast(t("Render code is empty"), true);
        return null;
      }
      render = { kind: "code", code: this.code };
    }
    return {
      type,
      ...(this.compTitle.trim() ? { title: this.compTitle.trim() } : {}),
      goodFor: this.goodFor.trim(),
      dataShape: this.dataShape,
      defaultSize: { w: this.w, h: this.h },
      render,
    };
  }

  private async create(): Promise<void> {
    const input = this.buildInput();
    if (!input) return;
    this.saving = true;
    try {
      await client.createComponent(input);
      showToast(t('Registered "{type}"', { type: input.type }));
      this.type = "";
      this.compTitle = "";
      this.goodFor = "";
      await this.refresh();
    } catch (e) {
      showToast(t("Couldn't register: {reason}", { reason: (e as Error).message }), true);
    } finally {
      this.saving = false;
    }
  }

  private async deleteComp(type: string): Promise<void> {
    try {
      await client.deleteComponent(type);
      await this.refresh();
    } catch (e) {
      showToast(t("Couldn't delete: {reason}", { reason: (e as Error).message }), true);
    }
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "components-dialog": ComponentsDialog;
  }
}
