import { onLocaleChange, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { Blueprint, Operation } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import {
  type GraphView,
  type LineageRecord,
  type MergeResult,
  type ScrubResult,
  type UserInfo,
  client,
} from "../api.js";
import { shortHash, tokens } from "./tokens.js";
import "./tree-view.js";
import "./localization-panel.js";
import "./version-graph.js";
import "./op-panel.js";
import "./history-panel.js";
import "./governance-panel.js";
import "./ingest-dialog.js";
import "./preview-canvas.js";
import "./refine-panel.js";
import type { VersionAction } from "./version-graph.js";

// The authoring shell: a version-controlled blueprint editor. Left = lineages,
// center = the layout tree + operation palette, right = the version DAG + the
// operation log with time-travel scrub. Fork / rebase / merge act on the graph.
@customElement("authoring-app")
export class AuthoringApp extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: flex; flex-direction: column; height: 100%; }
      header {
        display: flex; align-items: center; gap: 12px; padding: 10px 16px;
        border-bottom: 1px solid var(--gx-border); background: var(--gx-panel);
      }
      header .brand { font-weight: 600; }
      header .spacer { flex: 1; }
      main { display: grid; grid-template-columns: 220px 1fr 360px; flex: 1; min-height: 0; }
      .col { overflow: auto; padding: 12px; }
      .col + .col { border-inline-start: 1px solid var(--gx-border); }
      .bp { padding: 7px 9px; border-radius: 7px; cursor: pointer; border: 1px solid transparent; }
      .bp:hover { background: var(--gx-panel-2); }
      .bp.active { background: var(--gx-accent-soft); border-color: var(--gx-accent); }
      .bp .t { font-weight: 500; }
      .bp .s { font-size: 11px; color: var(--gx-text-dim); }
      .section { margin-bottom: 18px; }
      .bar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
      .preview-bar { background: var(--gx-amber); color: #1c1500; padding: 6px 10px; border-radius: 7px; display: flex; gap: 10px; align-items: center; }
      .preview-bar button { background: #1c1500; color: #fff; border-color: #1c1500; }
      .login { max-width: 340px; margin: 12vh auto; text-align: center; }
      .login .users { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
      .toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); padding: 9px 16px; border-radius: 8px; background: var(--gx-panel-2); border: 1px solid var(--gx-border); }
      .toast.err { border-color: var(--gx-red); color: var(--gx-red); }
      .conflicts { border: 1px solid var(--gx-red); border-radius: 8px; padding: 10px; margin-top: 10px; }
      .conflicts li { margin: 4px 0; font-size: 12px; }
      .merge-cta { border: 1px solid var(--gx-amber); border-radius: 8px; padding: 8px 10px; margin-bottom: 10px; }
      .viewtoggle { display: inline-flex; border: 1px solid var(--gx-border); border-radius: 7px; overflow: hidden; }
      .viewtoggle .seg { padding: 4px 12px; font-size: 12px; cursor: pointer; color: var(--gx-text-dim); }
      .viewtoggle .seg.on { background: var(--gx-accent); color: #fff; }
    `,
  ];

  @state() private session: UserInfo | null = null;
  @state() private users: UserInfo[] = [];
  @state() private blueprints: LineageRecord[] = [];
  @state() private currentId: string | null = null;
  @state() private graph: GraphView | null = null;
  @state() private selectedNodeId = "";
  @state() private previewSeq?: number;
  @state() private scrub?: ScrubResult;
  @state() private preview?: Blueprint; // reconstructed (scrub) or inspected version
  @state() private previewLabel = "";
  @state() private mergePicks: string[] = [];
  @state() private mergeResult?: MergeResult;
  @state() private toast?: { text: string; err?: boolean };
  @state() private showIngest = false;
  @state() private centerView: "tree" | "preview" = "tree";
  @state() private hydrated?: Record<string, unknown>;
  @state() private refineBusy = false;
  constructor() {
    super();
    localized(this);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.boot();
    // A blueprint's own words are translated on the server, so switching language
    // has to re-read the graph — repainting from the catalogue only moves the chrome.
    onLocaleChange(() => {
      void this.refreshList();
      void this.reloadGraph();
    });
  }

  private async boot() {
    try {
      this.users = await client.listUsers();
    } catch {
      /* server may be down; login will retry */
    }
    const saved = sessionStorage.getItem("authoring.user");
    if (saved) await this.loginAs(saved);
  }

  private flash(text: string, err = false) {
    this.toast = { text, err };
    setTimeout(() => (this.toast = undefined), 3800);
  }

  private async loginAs(userId: string) {
    try {
      this.session = await client.login(userId);
      sessionStorage.setItem("authoring.user", userId);
      await this.refreshList();
    } catch (e) {
      this.flash(t("login failed: {reason}", { reason: (e as Error).message }), true);
    }
  }

  private async refreshList() {
    const r = await client.listBlueprints();
    this.blueprints = r.blueprints;
  }

  private async open(id: string) {
    this.currentId = id;
    this.mergePicks = [];
    this.mergeResult = undefined;
    await this.reloadGraph(true);
  }

  private async reloadGraph(resetSelection = false) {
    if (!this.currentId) return;
    this.graph = await client.graph(this.currentId);
    this.previewSeq = undefined;
    this.scrub = undefined;
    this.preview = undefined;
    this.previewLabel = "";
    if (resetSelection || !this.selectedNodeId) this.selectedNodeId = this.graph.head.layout.id;
    await this.refreshHydration();
  }

  /** Hydrate bound providers of the currently shown version (preview mode only). */
  private async refreshHydration() {
    if (!this.currentId || !this.graph || this.centerView !== "preview") {
      this.hydrated = undefined;
      return;
    }
    const versionHash = (this.preview ?? this.graph.head).versionHash;
    try {
      this.hydrated = (await client.hydrate(this.currentId, versionHash)).data;
    } catch {
      this.hydrated = {};
    }
  }

  private async showPreview() {
    this.centerView = "preview";
    await this.refreshHydration();
  }

  private async onRefine(instruction: string) {
    if (!this.currentId || this.refineBusy) return;
    this.refineBusy = true;
    this.flash(t("refining…"));
    try {
      const res = await client.refine(this.currentId, instruction);
      if (!res.ok) return this.flash(res.error ?? t("refine failed"), true);
      await this.reloadGraph();
      await this.refreshList();
      this.flash(
        res.summary
          ? t("✓ {summary}", { summary: res.summary })
          : t("applied {count, plural, one {# change} other {# changes}}", {
              count: res.opCount ?? 0,
            })
      );
    } catch (e) {
      this.flash((e as Error).message, true);
    } finally {
      this.refineBusy = false;
    }
  }

  private async onBindTool(nodeId: string, toolName: string) {
    if (!this.currentId) return;
    this.flash(t("binding to {tool}… (authoring a reshape if needed)", { tool: toolName }));
    try {
      const res = await client.bindTool(this.currentId, nodeId, toolName);
      if (!res.ok) return this.flash(res.error ?? t("bind failed"), true);
      await this.reloadGraph();
      this.flash(
        res.generated
          ? t("bound to {tool} — live data via a generated reshape script", { tool: toolName })
          : t("bound to {tool} — live data", { tool: toolName })
      );
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private async onCreated(id: string, fellBack: boolean) {
    this.showIngest = false;
    await this.refreshList();
    await this.open(id);
    if (fellBack) this.flash(t("model unavailable — created from a deterministic sketch"));
  }

  private async onApplyOp(op: Operation) {
    if (!this.currentId || !this.graph) return;
    try {
      const res = await client.applyOp(this.currentId, op, this.graph.head.versionHash);
      if (!res.ok) return this.flash(res.error ?? t("operation rejected"), true);
      await this.reloadGraph();
      await this.refreshList();
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private async onScrub(uptoSeq: number | undefined) {
    if (!this.currentId) return;
    if (uptoSeq === undefined) {
      this.previewSeq = undefined;
      this.scrub = undefined;
      this.preview = undefined;
      this.previewLabel = "";
      return;
    }
    const res = await client.scrub(this.currentId, uptoSeq);
    this.scrub = res;
    this.previewSeq = uptoSeq;
    this.preview = res.reconstructed;
    this.previewLabel = `scrub @ op ${uptoSeq}`;
    this.selectedNodeId = res.reconstructed.layout.id;
    await this.refreshHydration();
  }

  private async onVersionAction(action: VersionAction, hash: string) {
    if (!this.currentId) return;
    try {
      if (action === "inspect") {
        this.preview = await client.getVersion(hash);
        this.previewLabel = `version ${shortHash(hash)}`;
        this.scrub = undefined;
        this.previewSeq = undefined;
        this.selectedNodeId = this.preview.layout.id;
        await this.refreshHydration();
      } else if (action === "fork") {
        const view = await client.fork(this.currentId, hash);
        await this.refreshList();
        await this.open(view.lineage.id);
        this.flash(t("forked at {hash}", { hash: shortHash(hash) }));
      } else if (action === "rebase") {
        const res = await client.rebase(this.currentId, hash);
        if (!res.ok)
          return this.flash(
            t("rebase conflict at op {seq}: {reason}", {
              seq: res.conflictOpSeq,
              reason: res.error,
            }),
            true
          );
        await this.refreshList();
        if (res.blueprintId) await this.open(res.blueprintId);
        this.flash(t("rebased onto a new lineage"));
      } else if (action === "merge-pick") {
        this.togglePick(hash);
      }
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private togglePick(hash: string) {
    const at = this.mergePicks.indexOf(hash);
    if (at >= 0) this.mergePicks = this.mergePicks.filter((h) => h !== hash);
    else this.mergePicks = [...this.mergePicks, hash].slice(-2);
    this.mergeResult = undefined;
  }

  private async doMerge() {
    if (this.mergePicks.length !== 2) return;
    try {
      const res = await client.merge(this.mergePicks[0], this.mergePicks[1]);
      if (!res.ok) {
        this.mergeResult = res;
        this.flash(
          t("{count, plural, one {# merge conflict} other {# merge conflicts}}", {
            count: res.conflicts.length,
          }),
          true
        );
        return;
      }
      this.mergePicks = [];
      this.mergeResult = undefined;
      await this.refreshList();
      if (res.blueprintId) await this.open(res.blueprintId);
      this.flash(t("merged into a new lineage"));
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private logout() {
    sessionStorage.removeItem("authoring.user");
    this.session = null;
    this.blueprints = [];
    this.currentId = null;
    this.graph = null;
  }

  // ── render ────────────────────────────────────────────────────────────────

  private renderLogin() {
    return html`
      <div class="login">
        <h2>${t("GenUI Authoring")}</h2>
        <p class="muted">${t("Version-controlled blueprint editing — fork, scrub, rebase, merge.")}</p>
        <div class="users">
          ${
            this.users.length === 0
              ? html`<p class="muted">${t("No users found — is the server running on :8787?")}</p>`
              : this.users.map(
                  (u) =>
                    html`<button class="primary" @click=${() => this.loginAs(u.id)}>${t("Sign in as {who}", { who: u.name ?? u.id })}</button>`
                )
          }
        </div>
      </div>
    `;
  }

  private renderCenter() {
    if (!this.graph)
      return html`<div class="col"><p class="muted">${t("Select or create a blueprint.")}</p></div>`;
    const shownLayout = (this.preview ?? this.graph.head).layout;
    const previewing = this.preview !== undefined;
    return html`
      <div class="col">
        <div class="bar">
          <strong>${this.graph.lineage.title}</strong>
          <span class="mono muted">${shortHash(this.graph.head.versionHash)}</span>
          ${this.graph.lineage.forkedFrom ? html`<span class="tag muted">${t("forked")}</span>` : ""}
          <span class="muted">· ${t("{count, plural, one {# node} other {# nodes}}", { count: this.graph.nodeCount })}</span>
        </div>
        ${
          previewing
            ? html`<div class="preview-bar">
              <span>${t("Previewing {what} (read-only)", { what: this.previewLabel })}</span>
              <button @click=${() => this.onScrub(undefined)}>${t("← back to head")}</button>
            </div>`
            : ""
        }
        <div class="section" style="margin-top:10px">
          <div class="bar">
            <div class="viewtoggle">
              <span class="seg ${this.centerView === "tree" ? "on" : ""}" @click=${() => (this.centerView = "tree")}>${t("Tree")}</span>
              <span class="seg ${this.centerView === "preview" ? "on" : ""}" @click=${() => this.showPreview()}>${t("Preview")}</span>
            </div>
            ${
              this.centerView === "preview"
                ? html`<span class="muted" style="font-size:11px">${
                    Object.keys(this.hydrated ?? {}).length > 0
                      ? t("live · {count, number} hydrated + sample", {
                          count: Object.keys(this.hydrated as object).length,
                        })
                      : t("live · sample data")
                  }</span>`
                : ""
            }
          </div>
          ${
            this.centerView === "tree"
              ? html`<tree-view .root=${shownLayout} .selected=${this.selectedNodeId} @select-node=${(e: CustomEvent<string>) => (this.selectedNodeId = e.detail)}></tree-view>`
              : html`<preview-canvas .root=${shownLayout} .hydrated=${this.hydrated}></preview-canvas>`
          }
        </div>
        ${
          !previewing
            ? html`<div class="section">
              <h3>${t("Refine · chat")}</h3>
              <refine-panel .operations=${this.graph.operations} .busy=${this.refineBusy} @refine=${(e: CustomEvent<string>) => this.onRefine(e.detail)}></refine-panel>
            </div>
            <div class="section">
              <h3>${t("Operations")}</h3>
              <op-panel .head=${this.graph.head} .selectedId=${this.selectedNodeId} @apply-op=${(e: CustomEvent<Operation>) => this.onApplyOp(e.detail)} @bind-tool=${(e: CustomEvent<{ nodeId: string; toolName: string }>) => this.onBindTool(e.detail.nodeId, e.detail.toolName)}></op-panel>
            </div>`
            : ""
        }
        <div class="section">
          <h3>${t("Governance · presubmit → approval → promote")}</h3>
          <governance-panel
            .blueprintId=${this.graph.lineage.id}
            .headVersion=${this.graph.head.versionHash}
            .currentUser=${this.session?.id ?? ""}
            .users=${this.users}
            @governance-changed=${() => this.refreshList()}
          ></governance-panel>
        </div>
      </div>
    `;
  }

  private renderRight() {
    if (!this.graph) return html`<div class="col"></div>`;
    return html`
      <div class="col">
        ${
          this.mergePicks.length === 2
            ? html`<div class="merge-cta">
              ${t("Merge")} <span class="mono">${shortHash(this.mergePicks[0])}</span> +
              <span class="mono">${shortHash(this.mergePicks[1])}</span>
              <button class="primary" @click=${() => this.doMerge()}>${t("run three-plane merge")}</button>
            </div>`
            : ""
        }
        ${
          this.mergeResult && !this.mergeResult.ok
            ? html`<div class="conflicts">
              <h3 style="color:var(--gx-red)">${t("Merge conflicts")}</h3>
              <ul>${this.mergeResult.conflicts.map((c) => html`<li><b>${c.kind}</b> <span class="mono">${c.ref}</span> — ${c.detail}</li>`)}</ul>
            </div>`
            : ""
        }
        <div class="section">
          <h3>${t("Localization")}</h3>
          <localization-panel .blueprint=${this.preview ?? this.graph.head}></localization-panel>
        </div>
        <div class="section">
          <h3>${t("Version graph")}</h3>
          <version-graph .versions=${this.graph.versions} .head=${this.graph.head.versionHash} .mergePicks=${this.mergePicks} @version-action=${(e: CustomEvent<{ action: VersionAction; hash: string }>) => this.onVersionAction(e.detail.action, e.detail.hash)}></version-graph>
        </div>
        <div class="section">
          <h3>${t("Operation log · scrub")}</h3>
          <history-panel .operations=${this.graph.operations} .scrub=${this.scrub} .previewSeq=${this.previewSeq} @scrub=${(e: CustomEvent<number | undefined>) => this.onScrub(e.detail)}></history-panel>
        </div>
      </div>
    `;
  }

  render() {
    if (!this.session) {
      return html`${this.renderLogin()}${this.renderToast()}`;
    }
    return html`
      <header>
        <span class="brand">⑂ ${t("GenUI Authoring")}</span>
        <span class="muted">${t("version control for blueprints")}</span>
        <span class="spacer"></span>
        <span class="muted">${this.session.name ?? this.session.id}</span>
        <gx-locale-picker></gx-locale-picker>
        <button @click=${() => this.logout()}>${t("sign out")}</button>
      </header>
      <main>
        <div class="col">
          <div class="bar">
            <h3 style="margin:0">${t("Blueprints")}</h3>
            <span class="spacer"></span>
            <button class="primary" @click=${() => (this.showIngest = true)}>${t("+ New")}</button>
          </div>
          ${this.blueprints.length === 0 ? html`<p class="muted">${t("None yet.")}</p>` : ""}
          ${this.blueprints.map(
            (
              b
            ) => html`<div class="bp ${this.currentId === b.id ? "active" : ""}" @click=${() => this.open(b.id)}>
              <div class="t">${b.title}</div>
              <div class="s">${b.sourceKind}${b.forkedFrom ? t(" · fork") : ""} · ${shortHash(b.headVersion)}</div>
            </div>`
          )}
        </div>
        ${this.renderCenter()}
        ${this.renderRight()}
      </main>
      ${
        this.showIngest
          ? html`<ingest-dialog
            @created=${(e: CustomEvent<{ id: string; fellBack: boolean }>) => this.onCreated(e.detail.id, e.detail.fellBack)}
            @close=${() => (this.showIngest = false)}
          ></ingest-dialog>`
          : ""
      }
      ${this.renderToast()}
    `;
  }

  private renderToast() {
    return this.toast
      ? html`<div class="toast ${this.toast.err ? "err" : ""}">${this.toast.text}</div>`
      : "";
  }
}
