import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { client } from "../api.js";
import { tokens } from "./tokens.js";

type Kind = "blank" | "prompt" | "prd" | "figma" | "screenshot";

// Built per render, not once at module load: t() must run after the locale is
// active, and again after the user switches it.
const sources = (): { kind: Kind; label: string; hint: string }[] => [
  { kind: "blank", label: t("Blank"), hint: t("Start from an empty root grid.") },
  {
    kind: "prompt",
    label: t("Prompt"),
    hint: t("Describe the dashboard in a sentence or two."),
  },
  {
    kind: "prd",
    label: t("PRD"),
    hint: t("Paste a product requirements doc; sections become a layout."),
  },
  {
    kind: "figma",
    label: t("Figma"),
    hint: t("Paste a Figma REST node tree (file or nodes JSON)."),
  },
  {
    kind: "screenshot",
    label: t("Screenshot"),
    hint: t("Upload a UI screenshot (vision → sketch)."),
  },
];

// New-blueprint dialog: pick an ingestion source and create a blueprint from it.
// All four ingestion families (§4) plus a blank start converge here; the server
// maps each to the IR → an unbound blueprint lineage.
@customElement("ingest-dialog")
export class IngestDialog extends LitElement {
  static styles = [
    tokens,
    css`
      :host { position: fixed; inset: 0; display: grid; place-items: center; background: rgba(0, 0, 0, 0.55); z-index: 50; }
      .modal { width: min(640px, 92vw); max-height: 88vh; overflow: auto; padding: 20px; }
      h2 { font-size: 16px; margin-bottom: 4px; }
      .tabs { display: flex; gap: 6px; flex-wrap: wrap; margin: 14px 0 6px; }
      .tab { padding: 6px 12px; border-radius: 999px; cursor: pointer; border: 1px solid var(--gx-border); font-size: 12px; }
      .tab.on { background: var(--gx-accent); border-color: var(--gx-accent); }
      .hint { font-size: 12px; color: var(--gx-text-dim); margin: 4px 0 10px; }
      input[type="text"] { width: 100%; margin-bottom: 10px; }
      textarea { width: 100%; min-height: 180px; font-family: ui-monospace, Menlo, monospace; font-size: 12px; resize: vertical; }
      .file { padding: 20px; border: 1px dashed var(--gx-border); border-radius: 8px; text-align: center; }
      .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
      .err { color: var(--gx-red); font-size: 12px; margin-top: 8px; }
      .fig-sample { font-size: 11px; }
    `,
  ];

  @state() private kind: Kind = "prompt";
  @state() private titleInput = "";
  @state() private text = "";
  @state() private figma = "";
  @state() private imageBase64 = "";
  @state() private mimeType = "";
  @state() private fileName = "";
  @state() private busy = false;
  @state() private err = "";
  constructor() {
    super();
    localized(this);
  }

  private close() {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }

  private done(id: string, fellBack: boolean) {
    this.dispatchEvent(
      new CustomEvent("created", { detail: { id, fellBack }, bubbles: true, composed: true })
    );
  }

  private async onFile(e: Event) {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    this.fileName = file.name;
    this.mimeType = file.type || "image/png";
    const dataUrl: string = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    this.imageBase64 = dataUrl.split(",")[1] ?? "";
  }

  private async submit() {
    this.busy = true;
    this.err = "";
    try {
      const title = this.titleInput.trim() || undefined;
      if (this.kind === "blank") {
        const view = await client.createBlueprint(title ?? t("Untitled blueprint"));
        return this.done(view.lineage.id, false);
      }
      if (this.kind === "figma") {
        let figma: unknown;
        try {
          figma = JSON.parse(this.figma);
        } catch {
          throw new Error(t("Figma input is not valid JSON"));
        }
        const r = await client.ingest({ kind: "figma", figma, ...(title && { title }) });
        return this.done(r.lineage.id, r.fellBack);
      }
      if (this.kind === "prompt" || this.kind === "prd") {
        if (!this.text.trim()) throw new Error(t("Enter some text first"));
        const r = await client.ingest({
          kind: this.kind,
          text: this.text,
          ...(title && { title }),
        });
        return this.done(r.lineage.id, r.fellBack);
      }
      // screenshot
      if (!this.imageBase64) throw new Error(t("Choose an image first"));
      const r = await client.ingest({
        kind: "screenshot",
        imageBase64: this.imageBase64,
        mimeType: this.mimeType,
        ...(title && { title }),
      });
      this.done(r.lineage.id, r.fellBack);
    } catch (e) {
      this.err = (e as Error).message;
    } finally {
      this.busy = false;
    }
  }

  private renderBody() {
    switch (this.kind) {
      case "blank":
        return html`<p class="hint">${t("A fresh lineage with an empty root grid — build it up with operations.")}</p>`;
      case "figma":
        return html`
          <textarea placeholder='{"document": { "type": "FRAME", "layoutMode": "VERTICAL", "children": [ … ] }}' .value=${this.figma} @input=${(e: Event) => (this.figma = (e.target as HTMLTextAreaElement).value)}></textarea>
          <p class="hint fig-sample">${t('Auto-layout frames → containers; named layers (e.g. "Revenue chart") → widgets.')}</p>
        `;
      case "screenshot":
        return html`
          <div class="file">
            <input type="file" accept="image/*" @change=${(e: Event) => this.onFile(e)} />
            ${this.fileName ? html`<p class="hint">${t("{file} ready", { file: this.fileName })}</p>` : html`<p class="hint">${t("Vision reads the layout; falls back to a labeled sketch offline.")}</p>`}
          </div>
        `;
      default:
        return html`<textarea placeholder=${this.kind === "prd" ? t("Paste the PRD…") : t("e.g. A sales overview with revenue KPIs, a monthly trend, and a breakdown by region")} .value=${this.text} @input=${(e: Event) => (this.text = (e.target as HTMLTextAreaElement).value)}></textarea>`;
    }
  }

  render() {
    const all = sources();
    const source = all.find((s) => s.kind === this.kind) as (typeof all)[number];
    return html`
      <div class="modal card" @click=${(e: Event) => e.stopPropagation()}>
        <h2>${t("New blueprint")}</h2>
        <div class="tabs">
          ${all.map((s) => html`<span class="tab ${this.kind === s.kind ? "on" : ""}" @click=${() => (this.kind = s.kind)}>${s.label}</span>`)}
        </div>
        <p class="hint">${source.hint}</p>
        <input type="text" placeholder=${t("Title (optional)")} .value=${this.titleInput} @input=${(e: Event) => (this.titleInput = (e.target as HTMLInputElement).value)} />
        ${this.renderBody()}
        ${this.err ? html`<p class="err">${this.err}</p>` : ""}
        <div class="actions">
          <button @click=${() => this.close()}>${t("Cancel")}</button>
          <button class="primary" ?disabled=${this.busy} @click=${() => this.submit()}>${this.busy ? t("Creating…") : t("Create")}</button>
        </div>
      </div>
    `;
  }

  connectedCallback(): void {
    super.connectedCallback();
    // Click on the backdrop (host) closes.
    this.addEventListener("click", () => this.close());
  }
}
