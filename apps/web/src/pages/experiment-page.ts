import { ApiError, type DashboardHydration, createDashboardHydration } from "@genui/client";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { ExperienceWire, ServeVariantResponse } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, session, showToast } from "../state.js";
import "../studio/dashboard-canvas.js";
import "../studio/legacy-notice.js";
import { emptyFrameContext } from "../studio/frame-context.js";
import { wireOf } from "../studio/wire.js";

// The live A/B serve view (Flow 2 §3.2): the visitor is bucketed into a variant
// (deterministic, sticky) and sees that blueprint. A demo goal button records a
// conversion. Change the ?as= identity to simulate different visitors.

@customElement("experiment-page")
export class ExperimentPage extends LitElement {
  @property() experimentId = "";
  @state() private served: ServeVariantResponse | null = null;
  @state() private visitor = `visitor-${Math.floor(Date.now() % 100000)}`;
  @state() private converted = false;
  /** 410 `{ archived: true }`: the served variant's checkpoint is archived. */
  @state() private archived = false;
  constructor() {
    super();
    localized(this);
  }

  @state() private hydration: DashboardHydration | null = null;
  @state() private wire: ExperienceWire | null = null;
  private readonly frameCtx = emptyFrameContext();

  disconnectedCallback(): void {
    this.hydration?.dispose();
    super.disconnectedCallback();
  }

  static styles = css`
    :host { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .banner { display: flex; align-items: center; gap: 12px; padding: 10px 18px; background: var(--gx-panel); border-bottom: 1px solid var(--gx-border); font-size: 13px; flex: none; }
    .pill { border-radius: 999px; padding: 2px 10px; font-size: 11px; font-weight: 700; }
    .a { background: rgba(129,140,248,.16); color: #a5b4fc; }
    .b { background: rgba(52,211,153,.16); color: #6ee7b7; }
    .spacer { flex: 1; }
    .dim { color: var(--gx-text-dim); }
    input { background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 7px; padding: 5px 8px; font: inherit; font-size: 12px; width: 130px; }
    button { font: inherit; border-radius: 8px; padding: 7px 14px; cursor: pointer; border: 1px solid var(--gx-border); background: var(--gx-panel-2); color: var(--gx-text); }
    button.goal { background: var(--gx-accent); border-color: var(--gx-accent); color: #fff; font-weight: 600; }
    button.goal.done { background: #22c55e; border-color: #22c55e; }
    .back { color: var(--gx-accent); cursor: pointer; }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const served = await client.serveVariant(this.experimentId, this.visitor);
      this.converted = false;
      this.archived = false;
      // Hydrate the VARIANT's checkpoint (not the head) so widget-level B shows
      // B's data, not A's.
      this.hydration?.dispose();
      this.hydration = createDashboardHydration({
        transport: (req) => client.hydrate(req),
        dashboardId: served.dashboardId,
        checkpointId: served.checkpointId,
        ...(session.get() !== null && { principalId: session.get()?.id }),
      });
      this.wire = wireOf(served);
      this.served = served;
    } catch (err) {
      if (err instanceof ApiError && err.archived) {
        // Not a failure to toast: the variant exists, its version is archived.
        this.served = null;
        this.wire = null;
        this.archived = true;
        return;
      }
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  render() {
    if (this.archived) return html`<legacy-notice></legacy-notice>`;
    const s = this.served;
    if (!s) return nothing;
    return html`
      <div class="banner">
        <span class="back" @click=${() => go("/")}>←</span>
        <strong>${s.title}</strong>
        <span class="pill ${s.variant.toLowerCase()}">${t("Variant {name}", { name: s.variant })}</span>
        <span class="dim">${t("visitor")}</span>
        <input .value=${this.visitor} @change=${(e: Event) => {
          this.visitor = (e.target as HTMLInputElement).value;
          void this.load();
        }} />
        <button @click=${() => this.reroll()}>${t("New visitor")}</button>
        <span class="spacer"></span>
        <span class="dim">${t("goal:")}</span>
        <button class="goal ${this.converted ? "done" : ""}" ?disabled=${this.converted} @click=${() => this.convert()}>
          ${this.converted ? t("✓ Converted") : s.goal}
        </button>
      </div>
      ${
        this.wire === null
          ? html`<legacy-notice></legacy-notice>`
          : html`<dashboard-canvas .wire=${this.wire} .hydration=${this.hydration} .frozenData=${null} .frame=${this.frameCtx}></dashboard-canvas>`
      }
    `;
  }

  private reroll(): void {
    this.visitor = `visitor-${Math.floor((Date.now() + Math.floor(performance.now())) % 1000000)}`;
    void this.load();
  }

  private async convert(): Promise<void> {
    try {
      await client.convertExperiment(this.experimentId, this.visitor);
      this.converted = true;
      showToast(t("Conversion recorded for variant {name}", { name: this.served?.variant ?? "" }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "experiment-page": ExperimentPage;
  }
}
