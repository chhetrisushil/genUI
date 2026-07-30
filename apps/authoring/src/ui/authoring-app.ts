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
      .col + .col { border-left: 1px solid var(--gx-border); }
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

  connectedCallback(): void {
    super.connectedCallback();
    void this.boot();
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
      this.flash(`login failed: ${(e as Error).message}`, true);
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
    this.flash("refining…");
    try {
      const res = await client.refine(this.currentId, instruction);
      if (!res.ok) return this.flash(res.error ?? "refine failed", true);
      await this.reloadGraph();
      await this.refreshList();
      this.flash(res.summary ? `✓ ${res.summary}` : `applied ${res.opCount ?? 0} change(s)`);
    } catch (e) {
      this.flash((e as Error).message, true);
    } finally {
      this.refineBusy = false;
    }
  }

  private async onBindTool(nodeId: string, toolName: string) {
    if (!this.currentId) return;
    this.flash(`binding to ${toolName}… (authoring a reshape if needed)`);
    try {
      const res = await client.bindTool(this.currentId, nodeId, toolName);
      if (!res.ok) return this.flash(res.error ?? "bind failed", true);
      await this.reloadGraph();
      this.flash(
        res.generated
          ? `bound to ${toolName} — live data via a generated reshape script`
          : `bound to ${toolName} — live data`
      );
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private async onCreated(id: string, fellBack: boolean) {
    this.showIngest = false;
    await this.refreshList();
    await this.open(id);
    if (fellBack) this.flash("model unavailable — created from a deterministic sketch");
  }

  private async onApplyOp(op: Operation) {
    if (!this.currentId || !this.graph) return;
    try {
      const res = await client.applyOp(this.currentId, op, this.graph.head.versionHash);
      if (!res.ok) return this.flash(res.error ?? "operation rejected", true);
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
        this.flash(`forked at ${shortHash(hash)}`);
      } else if (action === "rebase") {
        const res = await client.rebase(this.currentId, hash);
        if (!res.ok)
          return this.flash(`rebase conflict at op ${res.conflictOpSeq}: ${res.error}`, true);
        await this.refreshList();
        if (res.blueprintId) await this.open(res.blueprintId);
        this.flash("rebased onto a new lineage");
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
        this.flash(`${res.conflicts.length} merge conflict(s)`, true);
        return;
      }
      this.mergePicks = [];
      this.mergeResult = undefined;
      await this.refreshList();
      if (res.blueprintId) await this.open(res.blueprintId);
      this.flash("merged into a new lineage");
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
        <h2>GenUI Authoring</h2>
        <p class="muted">Version-controlled blueprint editing — fork, scrub, rebase, merge.</p>
        <div class="users">
          ${
            this.users.length === 0
              ? html`<p class="muted">No users found — is the server running on :8787?</p>`
              : this.users.map(
                  (u) =>
                    html`<button class="primary" @click=${() => this.loginAs(u.id)}>Sign in as ${u.name ?? u.id}</button>`
                )
          }
        </div>
      </div>
    `;
  }

  private renderCenter() {
    if (!this.graph)
      return html`<div class="col"><p class="muted">Select or create a blueprint.</p></div>`;
    const shownLayout = (this.preview ?? this.graph.head).layout;
    const previewing = this.preview !== undefined;
    return html`
      <div class="col">
        <div class="bar">
          <strong>${this.graph.lineage.title}</strong>
          <span class="mono muted">${shortHash(this.graph.head.versionHash)}</span>
          ${this.graph.lineage.forkedFrom ? html`<span class="tag muted">forked</span>` : ""}
          <span class="muted">· ${this.graph.nodeCount} nodes</span>
        </div>
        ${
          previewing
            ? html`<div class="preview-bar">
              <span>Previewing ${this.previewLabel} (read-only)</span>
              <button @click=${() => this.onScrub(undefined)}>← back to head</button>
            </div>`
            : ""
        }
        <div class="section" style="margin-top:10px">
          <div class="bar">
            <div class="viewtoggle">
              <span class="seg ${this.centerView === "tree" ? "on" : ""}" @click=${() => (this.centerView = "tree")}>Tree</span>
              <span class="seg ${this.centerView === "preview" ? "on" : ""}" @click=${() => this.showPreview()}>Preview</span>
            </div>
            ${
              this.centerView === "preview"
                ? html`<span class="muted" style="font-size:11px">${Object.keys(this.hydrated ?? {}).length > 0 ? `live · ${Object.keys(this.hydrated as object).length} hydrated + sample` : "live · sample data"}</span>`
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
              <h3>Refine · chat</h3>
              <refine-panel .operations=${this.graph.operations} .busy=${this.refineBusy} @refine=${(e: CustomEvent<string>) => this.onRefine(e.detail)}></refine-panel>
            </div>
            <div class="section">
              <h3>Operations</h3>
              <op-panel .head=${this.graph.head} .selectedId=${this.selectedNodeId} @apply-op=${(e: CustomEvent<Operation>) => this.onApplyOp(e.detail)} @bind-tool=${(e: CustomEvent<{ nodeId: string; toolName: string }>) => this.onBindTool(e.detail.nodeId, e.detail.toolName)}></op-panel>
            </div>`
            : ""
        }
        <div class="section">
          <h3>Governance · presubmit → approval → promote</h3>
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
              Merge <span class="mono">${shortHash(this.mergePicks[0])}</span> + <span class="mono">${shortHash(this.mergePicks[1])}</span>
              <button class="primary" @click=${() => this.doMerge()}>run three-plane merge</button>
            </div>`
            : ""
        }
        ${
          this.mergeResult && !this.mergeResult.ok
            ? html`<div class="conflicts">
              <h3 style="color:var(--gx-red)">Merge conflicts</h3>
              <ul>${this.mergeResult.conflicts.map((c) => html`<li><b>${c.kind}</b> <span class="mono">${c.ref}</span> — ${c.detail}</li>`)}</ul>
            </div>`
            : ""
        }
        <div class="section">
          <h3>Version graph</h3>
          <version-graph .versions=${this.graph.versions} .head=${this.graph.head.versionHash} .mergePicks=${this.mergePicks} @version-action=${(e: CustomEvent<{ action: VersionAction; hash: string }>) => this.onVersionAction(e.detail.action, e.detail.hash)}></version-graph>
        </div>
        <div class="section">
          <h3>Operation log · scrub</h3>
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
        <span class="brand">⑂ GenUI Authoring</span>
        <span class="muted">version control for blueprints</span>
        <span class="spacer"></span>
        <span class="muted">${this.session.name ?? this.session.id}</span>
        <button @click=${() => this.logout()}>sign out</button>
      </header>
      <main>
        <div class="col">
          <div class="bar">
            <h3 style="margin:0">Blueprints</h3>
            <span class="spacer"></span>
            <button class="primary" @click=${() => (this.showIngest = true)}>+ New</button>
          </div>
          ${this.blueprints.length === 0 ? html`<p class="muted">None yet.</p>` : ""}
          ${this.blueprints.map(
            (
              b
            ) => html`<div class="bp ${this.currentId === b.id ? "active" : ""}" @click=${() => this.open(b.id)}>
              <div class="t">${b.title}</div>
              <div class="s">${b.sourceKind}${b.forkedFrom ? " · fork" : ""} · ${shortHash(b.headVersion)}</div>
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
