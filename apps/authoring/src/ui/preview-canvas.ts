import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { HydrationStore } from "@loomwork/ui-hydration/client";
import {
  type DomRenderHandle,
  litRegistry,
  renderBlueprintDom,
} from "@loomwork/ui-renderer-lit/dom";
import "@loomwork/ui-renderer-lit/register"; // registers the lu-* elements
import type { Blueprint } from "@loomwork/blueprint-runtime";
import { InMemoryProjectionRuntime } from "@loomwork/projection-runtime";
import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import { tokens } from "./tokens.js";

// The Blueprint canvas of the authoring app: `renderBlueprintDom` over a COMPILED Blueprint with
// loom-ui's own registry (`litRegistry`: the five framework kinds plus notes; an authoring page has
// no widget frame). Used by the editor's preview AND by the published page, so what an author
// previews is drawn by the code the visitor gets.
//
// DATA. Nothing here fetches. The host hands it values (a hydrate result, or `GET …/preview`
// samples keyed by a preview-only handle), per-handle errors, and the handles still waiting; the
// canvas publishes them into a `HydrationStore` that the rendered tree subscribes to. A revision of
// the Blueprint lands with `handle.update` (focus and typed input survive), never a remount.
// A new `scope` (another lineage / page) is a new store and a fresh tree.

export interface CanvasData {
  /** handle -> the value its widget draws. */
  values?: Readonly<Record<string, unknown>>;
  /** handle -> why it could not be loaded. */
  errors?: Readonly<Record<string, string>>;
  /** Handles whose data has been asked for and has not arrived. */
  pending?: readonly string[];
  /** Handles delivered with no rows ("no data", not an error). */
  empty?: readonly string[];
}

/**
 * Publish `data` into `store`: values first (a value is ready), then the states that carry no value.
 * A handle the host no longer mentions keeps what it has (the store is per scope; a stale handle is
 * unreferenced by the next Blueprint, so nothing draws it).
 */
export function primeStore(store: HydrationStore, data: CanvasData): void {
  for (const [handle, value] of Object.entries(data.values ?? {}))
    store.setValue(handle, value, { state: "ready" });
  for (const [handle, message] of Object.entries(data.errors ?? {}))
    store.setStatus(handle, {
      state: "error",
      finding: { code: "hydrate-failed", severity: "error", message },
    });
  for (const handle of data.pending ?? []) store.setStatus(handle, { state: "pending" });
  for (const handle of data.empty ?? []) store.setStatus(handle, { state: "empty" });
}

@customElement("preview-canvas")
export class PreviewCanvas extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .surface {
        background: var(--gx-bg, #0e1116);
        border: 1px solid var(--gx-border);
        border-radius: 10px;
        padding: 14px;
        container-type: inline-size;
      }
      .empty { color: var(--gx-text-dim); padding: 30px; text-align: center; }
      /* loom-ui writes the grid template and each cell's lines inline; this app owns the rhythm. */
      [data-layout] { gap: 12px; }
      [data-layout="grid"] { grid-auto-rows: minmax(84px, auto); align-content: start; }
      [data-widget-id] { min-width: 0; }
    `,
  ];

  /** The compiled Blueprint to draw. */
  @property({ attribute: false }) blueprint: Blueprint | null = null;
  /** What the store belongs to (a lineage id, a page token): a change starts a fresh tree. */
  @property() scope = "";
  @property({ attribute: false }) data: CanvasData = {};

  private runtime: InMemoryProjectionRuntime | null = null;
  private store: HydrationStore | null = null;
  private handle: DomRenderHandle | null = null;
  private mountedIn: HTMLElement | null = null;
  private storeScope: string | null = null;

  constructor() {
    super();
    localized(this);
  }

  disconnectedCallback(): void {
    this.teardown();
    super.disconnectedCallback();
  }

  private teardown(): void {
    try {
      this.handle?.dispose();
    } catch (e) {
      console.warn("[authoring] canvas dispose", e);
    }
    this.handle = null;
    this.mountedIn = null;
    this.store = null;
    this.runtime = null;
    this.storeScope = null;
  }

  private get mount(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".mount") ?? null;
  }

  /** The element the tree is drawn into (tests and the host read the rendered widgets from here). */
  get rendered(): HTMLElement | null {
    return this.mount;
  }

  protected updated(): void {
    const mount = this.mount;
    const blueprint = this.blueprint;
    // No mount element is rendered for an absent or empty Blueprint: drop the tree.
    if (mount === null || blueprint === null) {
      this.teardown();
      return;
    }
    // Another scope, or the mount element itself was replaced by a re-render: a fresh tree.
    if (this.handle !== null && (this.storeScope !== this.scope || this.mountedIn !== mount))
      this.teardown();
    if (this.handle === null || this.store === null || this.runtime === null) {
      const runtime = new InMemoryProjectionRuntime();
      const store = new HydrationStore(runtime, { experienceId: this.scope || "authoring" });
      primeStore(store, this.data);
      this.runtime = runtime;
      this.store = store;
      this.storeScope = this.scope;
      this.mountedIn = mount;
      this.handle = renderBlueprintDom(mount, blueprint, {
        projectionRuntime: runtime,
        executionId: store.executionId,
        registry: litRegistry,
        title: "none", // the page has its own header
      });
      return;
    }
    // Same scope: values land first, then the revision, so a widget never flashes empty.
    primeStore(this.store, this.data);
    const report = this.handle.update(blueprint);
    if (report.findings.length > 0) console.warn("[authoring] recompose", report.findings);
  }

  render() {
    if (this.blueprint === null) return html`<div class="empty">${t("No blueprint loaded.")}</div>`;
    if (this.blueprint.layout.children.length === 0)
      return html`<div class="surface"><div class="empty">${t("This blueprint is empty — add widgets to see them here.")}</div></div>`;
    return html`<div class="surface"><div class="mount"></div></div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "preview-canvas": PreviewCanvas;
  }
}
