import { signInWithPassword } from "@genui/client";
import { onLocaleChange, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import {
  type Experience,
  type GraphView,
  type HydrateResult,
  type LineageRecord,
  type MergeResult,
  type Operation,
  type PreviewPayload,
  type ScrubResult,
  type UserInfo,
  client,
} from "../api.js";
import type { CanvasData } from "./preview-canvas.js";
import { shortHash, tokens } from "./tokens.js";
import "./tree-view.js";
import "./localization-panel.js";
import "./version-graph.js";
import "./op-panel.js";
import "./history-panel.js";
import "./governance-panel.js";
import "./approval-inbox.js";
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
  @state() private authMode: "open" | "password" = "open";
  @state() private signInError: string | null = null;
  @state() private signingIn = false;
  @state() private authModeFailed = false;
  @state() private blueprints: LineageRecord[] = [];
  @state() private currentId: string | null = null;
  @state() private graph: GraphView | null = null;
  @state() private selectedNodeId = "";
  @state() private previewSeq?: number;
  @state() private scrub?: ScrubResult;
  /** A scrubbed or inspected version (read-only): the tree it shows and the STORED hash the canvas draws. */
  @state() private viewing?: { experience: Experience; versionHash: string };
  @state() private previewLabel = "";
  @state() private mergePicks: string[] = [];
  @state() private mergeResult?: MergeResult;
  @state() private toast?: { text: string; err?: boolean };
  @state() private showIngest = false;
  @state() private centerView: "tree" | "preview" = "tree";
  /** The canvas payload (`GET …/preview`) and the hydrate result for the version it draws. */
  @state() private canvas?: PreviewPayload;
  @state() private hydrated?: HydrateResult;
  @state() private hydrating = false;
  @state() private refineBusy = false;
  /** The server's GENUI_ALLOW_SELF_APPROVAL opt-out, read once at sign-in. */
  @state() private selfApprovalAllowed = false;
  /** The shell shows the editor, or the approver inbox ("Awaiting your approval"). */
  @state() private mode: "editor" | "inbox" = "editor";
  constructor() {
    super();
    localized(this);
  }

  private offLocale?: () => void;

  connectedCallback(): void {
    super.connectedCallback();
    void this.boot();
    // A blueprint's own words are translated on the server, so switching language
    // has to re-read the graph and the canvas payload (a recompile in the new language,
    // landed with `handle.update`) — repainting from the catalogue only moves the chrome.
    this.offLocale = onLocaleChange(() => {
      void this.refreshList();
      void this.reloadGraph();
    });
  }

  disconnectedCallback(): void {
    this.offLocale?.();
    this.offLocale = undefined;
    super.disconnectedCallback();
  }

  private async boot() {
    // Public and decisive: password mode has no picker (the directory needs a token) and cannot
    // restore a session from a stored id.
    try {
      // The client maps ONLY a 404 (an older server without the endpoint) to the demo picker.
      this.authMode = await client.authMode();
      this.authModeFailed = false;
    } catch {
      this.authModeFailed = true; // never guess "open": the sign-in shows an error with a Retry
      return;
    }
    if (this.authMode === "password") return;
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
      this.selfApprovalAllowed = await client.selfApprovalAllowed().catch(() => false);
      sessionStorage.setItem("authoring.user", userId);
      await this.refreshList();
    } catch (e) {
      this.flash(t("login failed: {reason}", { reason: (e as Error).message }), true);
    }
  }

  /** Password-mode sign-in. The password is cleared from the form whatever the outcome. */
  private async submitSignIn(e: SubmitEvent) {
    e.preventDefault(); // never let the form navigate: that would put the fields in the URL
    const form = e.target as HTMLFormElement;
    const user = (form.elements.namedItem("username") as HTMLInputElement).value;
    const pw = form.elements.namedItem("password") as HTMLInputElement;
    this.signingIn = true;
    this.signInError = null;
    try {
      const out = await signInWithPassword((u, p) => client.login(u, p), user, pw.value);
      if (!out.ok) {
        this.signInError =
          out.reason === "invalid"
            ? t("Invalid user or password.")
            : out.reason === "missing"
              ? t("Enter your user and password.")
              : t("Could not sign in. Try again.");
        return;
      }
      this.session = out.user;
      this.selfApprovalAllowed = await client.selfApprovalAllowed().catch(() => false);
      await this.refreshList();
    } finally {
      pw.value = "";
      this.signingIn = false;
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
    this.viewing = undefined;
    this.previewLabel = "";
    if (resetSelection || !this.selectedNodeId)
      this.selectedNodeId = this.graph.head?.root.id ?? "";
    await this.refreshCanvas();
  }

  /** The version the center column shows: a scrubbed / inspected one, else the head. */
  private get shown(): Experience | undefined {
    return this.viewing?.experience ?? this.graph?.head;
  }

  private canvasSeq = 0;

  /**
   * Fetch the canvas payload for the version shown (compiled in the active locale, with samples for
   * unbound nodes), then hydrate its bound providers. Preview mode only; a newer request wins.
   */
  private async refreshCanvas() {
    const id = this.currentId;
    const graph = this.graph;
    if (!id || !graph || this.centerView !== "preview") {
      this.canvas = undefined;
      this.hydrated = undefined;
      this.hydrating = false;
      return;
    }
    const seq = ++this.canvasSeq;
    const versionHash = this.viewing?.versionHash ?? graph.head?.versionHash;
    if (versionHash === undefined) {
      // A redacted view (the head is another principal's): nothing to draw.
      this.canvas = undefined;
      this.hydrated = undefined;
      this.hydrating = false;
      return;
    }
    try {
      const canvas = await client.preview(id, versionHash);
      if (seq !== this.canvasSeq) return;
      const live = canvas.inventory.handles.length > 0;
      // Samples draw at once; the real handles wait for their hydrate.
      this.canvas = canvas;
      this.hydrated = undefined;
      this.hydrating = live;
      if (!live) return;
      const hydrated = await client.hydrate(id, versionHash).catch(
        (e: Error): HydrateResult => ({
          data: {},
          errors: Object.fromEntries(canvas.inventory.handles.map((h) => [h.handle, e.message])),
        })
      );
      if (seq !== this.canvasSeq) return;
      this.hydrated = hydrated;
    } catch (e) {
      if (seq !== this.canvasSeq) return;
      this.canvas = undefined;
      this.flash((e as Error).message, true);
    } finally {
      if (seq === this.canvasSeq) this.hydrating = false;
    }
  }

  /** What the canvas draws: preview samples, then the hydrated values over them. */
  private canvasData(): CanvasData {
    const canvas = this.canvas;
    if (!canvas) return {};
    const handles = canvas.inventory.handles.map((h) => h.handle);
    const hydrated = this.hydrated;
    return {
      values: { ...canvas.samples, ...(hydrated?.data ?? {}) },
      errors: hydrated?.errors ?? {},
      pending: hydrated === undefined ? handles : [],
      empty:
        hydrated === undefined
          ? []
          : handles.filter((h) => !(h in hydrated.data) && !(h in hydrated.errors)),
    };
  }

  private async showPreview() {
    this.centerView = "preview";
    await this.refreshCanvas();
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
    if (!this.currentId || !this.graph?.head) return;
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
      this.viewing = undefined;
      this.previewLabel = "";
      await this.refreshCanvas();
      return;
    }
    const res = await client.scrub(this.currentId, uptoSeq);
    this.scrub = res;
    this.previewSeq = uptoSeq;
    // The canvas draws the STORED version at that barrier (the replay reproduced it when `matchesStored`).
    this.viewing = { experience: res.reconstructed, versionHash: res.storedVersion };
    this.previewLabel = `scrub @ op ${uptoSeq}`;
    this.selectedNodeId = res.reconstructed.root.id;
    await this.refreshCanvas();
  }

  private async onVersionAction(action: VersionAction, hash: string) {
    if (!this.currentId) return;
    try {
      if (action === "inspect") {
        const experience = await client.getVersion(hash);
        this.viewing = { experience, versionHash: hash };
        this.previewLabel = `version ${shortHash(hash)}`;
        this.scrub = undefined;
        this.previewSeq = undefined;
        this.selectedNodeId = experience.root.id;
        await this.refreshCanvas();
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
    void client.logout();
    sessionStorage.removeItem("authoring.user");
    this.session = null;
    this.mode = "editor";
    this.selfApprovalAllowed = false;
    this.blueprints = [];
    this.currentId = null;
    this.graph = null;
  }

  // ── render ────────────────────────────────────────────────────────────────

  private renderLogin() {
    if (this.authModeFailed) {
      return html`
        <div class="login">
          <h2>${t("GenUI Authoring")}</h2>
          <p class="muted" role="alert">${t("Could not reach the server to check how to sign in.")}</p>
          <div class="users">
            <button class="primary" @click=${() => void this.boot()}>${t("Retry")}</button>
          </div>
        </div>
      `;
    }
    if (this.authMode === "password") {
      return html`
        <form class="login" autocomplete="on" @submit=${(e: SubmitEvent) => void this.submitSignIn(e)}>
          <h2>${t("GenUI Authoring")}</h2>
          <p class="muted">${t("Version-controlled blueprint editing — fork, scrub, rebase, merge.")}</p>
          <div class="users">
            <input name="username" type="text" aria-label=${t("User")} placeholder=${t("User")} autocomplete="username" autocapitalize="off" spellcheck="false" required />
            <input name="password" type="password" aria-label=${t("Password")} placeholder=${t("Password")} autocomplete="current-password" required />
            ${this.signInError !== null ? html`<p class="muted" role="alert">${this.signInError}</p>` : nothing}
            <button class="primary" type="submit" ?disabled=${this.signingIn}>${t("Sign in")}</button>
          </div>
        </form>
      `;
    }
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
    const graphHead = this.graph.head;
    if (graphHead === undefined)
      // Redacted: the head is filed under another principal's lineage. Say so; draw nothing of it.
      return html`<div class="col">
        <div class="bar"><strong>${this.graph.lineage.title}</strong>
          <span class="tag muted">${t("foreign head")}</span></div>
        <p class="muted">${t("This head belongs to another principal's lineage, so its content is not shown here. Fork or rebase from one of your own versions.")}</p>
      </div>`;
    const shown = this.shown as Experience;
    const previewing = this.viewing !== undefined;
    return html`
      <div class="col">
        <div class="bar">
          <strong>${this.graph.lineage.title}</strong>
          <span class="mono muted">${shortHash(graphHead.versionHash)}</span>
          ${this.graph.headForeign ? html`<span class="tag muted" title=${t("This head belongs to another lineage — edit it before submitting.")}>${t("foreign head")}</span>` : ""}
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
                    Object.keys(this.hydrated?.data ?? {}).length > 0
                      ? t("live · {count, number} hydrated + sample", {
                          count: Object.keys(this.hydrated?.data ?? {}).length,
                        })
                      : this.hydrating
                        ? t("live · loading data…")
                        : t("live · sample data")
                  }</span>`
                : ""
            }
          </div>
          ${
            this.centerView === "tree"
              ? html`<tree-view .root=${shown.root} .selected=${this.selectedNodeId} @select-node=${(e: CustomEvent<string>) => (this.selectedNodeId = e.detail)}></tree-view>`
              : html`<preview-canvas .blueprint=${this.canvas?.blueprint ?? null} .scope=${this.graph.lineage.id} .data=${this.canvasData()}></preview-canvas>`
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
              <op-panel .head=${graphHead} .selectedId=${this.selectedNodeId} @apply-op=${(e: CustomEvent<Operation>) => this.onApplyOp(e.detail)} @bind-tool=${(e: CustomEvent<{ nodeId: string; toolName: string }>) => this.onBindTool(e.detail.nodeId, e.detail.toolName)}></op-panel>
            </div>`
            : ""
        }
        <div class="section">
          <h3>${t("Governance · presubmit → approval → promote")}</h3>
          <governance-panel
            .blueprintId=${this.graph.lineage.id}
            .headVersion=${graphHead.versionHash}
            .currentUser=${this.session?.id ?? ""}
            .users=${this.users}
            .headForeign=${this.graph.headForeign}
            .selfApprovalAllowed=${this.selfApprovalAllowed}
            @governance-changed=${() => this.refreshList()}
          ></governance-panel>
        </div>
      </div>
    `;
  }

  private renderRight() {
    if (!this.graph) return html`<div class="col"></div>`;
    const headHash = this.graph.head?.versionHash ?? "";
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
          <localization-panel .experience=${this.shown}></localization-panel>
        </div>
        <div class="section">
          <h3>${t("Version graph")}</h3>
          <version-graph .versions=${this.graph.versions} .head=${headHash} .mergePicks=${this.mergePicks} @version-action=${(e: CustomEvent<{ action: VersionAction; hash: string }>) => this.onVersionAction(e.detail.action, e.detail.hash)}></version-graph>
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
        <div class="viewtoggle">
          <span class="seg ${this.mode === "editor" ? "on" : ""}" @click=${() => (this.mode = "editor")}>${t("Editor")}</span>
          <span class="seg ${this.mode === "inbox" ? "on" : ""}" @click=${() => (this.mode = "inbox")}>${t("Awaiting your approval")}</span>
        </div>
        <span class="muted">${this.session.name ?? this.session.id}</span>
        <genui-locale-picker></genui-locale-picker>
        <button @click=${() => this.logout()}>${t("sign out")}</button>
      </header>
      ${this.mode === "inbox" ? html`<approval-inbox @inbox-voted=${() => this.refreshList()}></approval-inbox>` : this.renderEditor()}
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

  private renderEditor() {
    return html`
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
    `;
  }

  private renderToast() {
    return this.toast
      ? html`<div class="toast ${this.toast.err ? "err" : ""}">${this.toast.text}</div>`
      : "";
  }
}
