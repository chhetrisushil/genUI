import { formatList, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { CheckResult } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { type GovernanceView, type StoredReport, type UserInfo, client } from "../api.js";
import { publicPagePath } from "../base.js";
import { approverChoices, canVote, clampQuorum, hasOtherApprover } from "../model.js";
import { shortHash, tokens } from "./tokens.js";

// The governance pipeline surface: run the presubmit gate, request approval
// (a durable suspension), collect quorum votes, and promote/roll back the
// production pointer. Self-contained — fetches its own view and refreshes after
// each action; emits `governance-changed` so the shell can resync the graph.
//
// The checks shown are the SERVER's report (the gate is the server's: it holds the tool registry
// and the deployed renderer registry), never a client re-computation. The two-person rule is the
// default: approvers are chosen from everyone BUT the asker (and at least one is required), and the
// vote buttons go only to a listed approver who is not the asker.
@customElement("governance-panel")
export class GovernancePanel extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .prod { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px; margin-bottom: 12px; border: 1px solid var(--gx-border); }
      .prod.live { border-color: var(--gx-green); background: rgba(63, 185, 80, 0.08); }
      .check { display: flex; gap: 8px; padding: 4px 0; font-size: 12px; align-items: baseline; }
      .badge { font-size: 10px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--gx-border); white-space: nowrap; }
      .pass { color: var(--gx-green); border-color: var(--gx-green); }
      .warn { color: var(--gx-amber); border-color: var(--gx-amber); }
      .fail { color: var(--gx-red); border-color: var(--gx-red); }
      .approval { border: 1px solid var(--gx-border); border-radius: 8px; padding: 9px 11px; margin: 8px 0; }
      .approval .hdr { display: flex; align-items: center; gap: 8px; }
      .votes { font-size: 11px; margin-top: 5px; }
      .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 8px 0; }
      .sub { font-size: 11px; }
      details { margin-bottom: 12px; }
      summary { cursor: pointer; color: var(--gx-text-dim); font-size: 12px; }
      .promo { font-size: 11px; padding: 3px 0; display: flex; gap: 8px; align-items: center; }
      .publink { display: flex; align-items: center; gap: 8px; padding: 8px 10px; margin-bottom: 12px; border: 1px solid var(--gx-green); border-radius: 8px; background: rgba(63, 185, 80, 0.06); }
      .publink a { color: var(--gx-accent); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; font-size: 12px; }
      .publink a:hover { text-decoration: underline; }
    `,
  ];

  @property() blueprintId = "";
  @property() headVersion = "";
  @property() currentUser = "";
  /** The head carries another lineage's id: it can be neither submitted nor promoted from here. */
  @property({ type: Boolean }) headForeign = false;
  @property({ attribute: false }) users: UserInfo[] = [];
  /** The server's opt-out (`GET /api/authoring/policy`): when on, the creator may vote on their own request. */
  @property({ type: Boolean }) selfApprovalAllowed = false;

  @state() private view?: GovernanceView;
  @state() private report?: StoredReport;
  @state() private quorum = 1;
  @state() private approvers: string[] = [];
  @state() private busy = false;
  @state() private err = "";
  @state() private copied = false;
  constructor() {
    super();
    localized(this);
  }

  updated(changed: Map<string, unknown>) {
    if (changed.has("blueprintId")) {
      this.report = undefined;
      this.err = "";
      void this.load();
    }
  }

  private async load() {
    if (!this.blueprintId) return;
    this.view = await client.governance(this.blueprintId);
    if (this.view.headReport?.versionHash === this.headVersion) this.report = this.view.headReport;
  }

  private async run<T>(fn: () => Promise<T>) {
    this.busy = true;
    this.err = "";
    try {
      await fn();
      await this.load();
      this.dispatchEvent(new CustomEvent("governance-changed", { bubbles: true, composed: true }));
    } catch (e) {
      this.err = (e as Error).message;
      // 409: what this row showed is stale (or the approval settled). Re-read so the next vote is
      // on the current approval; the message stays.
      if ((e as { status?: number }).status === 409) await this.load().catch(() => undefined);
    } finally {
      this.busy = false;
    }
  }

  private toggleApprover(id: string) {
    if (id === this.currentUser) return; // the asker cannot approve their own request
    this.approvers = this.approvers.includes(id)
      ? this.approvers.filter((a) => a !== id)
      : [...this.approvers, id];
  }

  private renderCheck(c: CheckResult) {
    const icon = c.status === "pass" ? "✓" : c.status === "warn" ? "⚠" : "✗";
    // Statuses are wire enums, so they are mapped to copy rather than shown raw.
    const label = t("{status, select, pass {pass} warn {warn} fail {fail} other {{status}}}", {
      status: c.status,
    });
    return html`<div class="check"><span class="badge ${c.status}">${icon} ${label}</span><span><b>${c.title}</b> — <span class="muted">${c.detail}</span></span></div>`;
  }

  private renderReport() {
    const reportForHead = this.report && this.report.versionHash === this.headVersion;
    return html`
      <h3>${t("Presubmit gate")}</h3>
      <div class="row">
        <button ?disabled=${this.busy} @click=${() => this.run(async () => (this.report = await client.presubmit(this.blueprintId, this.headVersion)))}>${t("Run presubmit on head")}</button>
        ${this.report ? html`<span class="badge ${this.report.verdict === "pass" ? "pass" : "fail"}">${this.report.verdict.toUpperCase()}</span> <span class="mono muted">${shortHash(this.report.reportHash)}</span>` : ""}
      </div>
      ${reportForHead ? this.report?.checks.map((c) => this.renderCheck(c)) : this.report ? html`<p class="sub muted">${t("Report is for a different version — re-run on head.")}</p>` : ""}
      ${
        this.headForeign
          ? html`<p class="sub" style="color:var(--gx-amber)">${t("This head belongs to another lineage — edit it before submitting.")}</p>`
          : ""
      }
      ${
        reportForHead && this.report?.verdict === "pass" && !this.headForeign
          ? html`
            <div class="row" style="margin-top:10px">
              <label class="sub">${t("quorum")}</label>
              <input type="number" min="1" max=${Math.max(1, this.approvers.length)} style="width:56px" .value=${String(clampQuorum(this.quorum, this.approvers.length))} @input=${(e: Event) => (this.quorum = Math.max(1, Number((e.target as HTMLInputElement).value) || 1))} />
              <span class="sub muted">${t("approvers:")}</span>
              ${approverChoices(this.users, this.currentUser).map((u) => html`<label class="sub"><input type="checkbox" .checked=${this.approvers.includes(u.id)} @change=${() => this.toggleApprover(u.id)} /> ${u.name ?? u.id}</label>`)}
            </div>
            <div class="row">
              <button class="primary" ?disabled=${this.busy || !hasOtherApprover(this.approvers, this.currentUser)} @click=${() =>
                this.run(async () => {
                  const r = await client.submitApproval(this.blueprintId, {
                    versionHash: this.headVersion,
                    quorum: clampQuorum(this.quorum, this.approvers.length),
                    approvers: this.approvers,
                  });
                  if (!r.ok) this.err = r.error ?? t("submit failed");
                })}>${t("Submit for approval →")}</button>
              ${hasOtherApprover(this.approvers, this.currentUser) ? "" : html`<span class="sub muted">${t("name at least one approver other than yourself")}</span>`}
            </div>
          `
          : ""
      }
    `;
  }

  private renderApprovals() {
    const approvals = this.view?.approvals ?? [];
    if (approvals.length === 0) return "";
    return html`
      <h3 style="margin-top:16px">${t("Approvals")}</h3>
      ${approvals.map((a) => {
        const mayVote = canVote(a, this.currentUser, this.selfApprovalAllowed);
        const approves = a.votes.filter((v) => v.decision === "approve").length;
        return html`
          <div class="approval">
            <div class="hdr">
              <span class="badge ${a.status === "approved" ? "pass" : a.status === "rejected" ? "fail" : "warn"}">${t("{status, select, approved {approved} rejected {rejected} pending {pending} superseded {superseded} other {{status}}}", { status: a.status })}</span>
              <span class="mono">${shortHash(a.versionHash)}</span>
              <span class="sub muted">${t("↔ report {hash} · {approves} of {quorum} approvals", { hash: shortHash(a.reportHash), approves, quorum: a.requiredQuorum })}</span>
            </div>
            <div class="votes muted">
              ${a.votes.length === 0 ? t("no votes yet") : a.votes.map((v) => `${v.approver}:${v.decision}`).join("  ·  ")}${a.approvers.length ? html` <span class="sub">${t("— approvers: {who}", { who: formatList(a.approvers) })}</span>` : ""}
            </div>
            ${
              mayVote
                ? html`<div class="row">
                  <button ?disabled=${this.busy || a.viewDigest === undefined} @click=${() => this.run(() => client.vote(a.id, "approve", a.viewDigest ?? ""))}>${t("approve")}</button>
                  <button ?disabled=${this.busy || a.viewDigest === undefined} style="border-color:var(--gx-red);color:var(--gx-red)" @click=${() => this.run(() => client.vote(a.id, "reject", a.viewDigest ?? ""))}>${t("reject")}</button>
                </div>`
                : ""
            }
            ${
              a.status === "approved" && this.view?.production?.versionHash !== a.versionHash
                ? html`<div class="row"><button class="primary" ?disabled=${this.busy} @click=${() => this.run(() => client.promote(this.blueprintId, a.versionHash))}>${t("Promote to production →")}</button></div>`
                : ""
            }
          </div>
        `;
      })}
    `;
  }

  private renderPromotions() {
    const proms = this.view?.promotions ?? [];
    if (proms.length === 0) return "";
    const currentVersion = this.view?.production?.versionHash;
    // Rollback targets: a promotion the rehash could not prove, or whose approval is no longer
    // `approved`, is history only (the server refuses it too).
    const approvedIds = new Set(
      (this.view?.approvals ?? []).filter((a) => a.status === "approved").map((a) => a.id)
    );
    const promotedVersions = [
      ...new Set(
        proms
          .filter(
            (p) =>
              p.action === "promote" &&
              p.migrationStatus !== "uncarried" &&
              approvedIds.has(p.approvalId)
          )
          .map((p) => p.versionHash)
      ),
    ];
    return html`
      <details>
        <summary>${t("Promotion history ({count}) · rollback", { count: proms.length })}</summary>
        ${proms.map((p) => html`<div class="promo"><span class="badge ${p.action === "promote" ? "pass" : "warn"}">${p.action}</span><span class="mono">${shortHash(p.versionHash)}</span><span class="muted">${p.actor} · ${t("{when, time, short}", { when: new Date(p.createdAt) })}</span></div>`)}
        <div class="row">
          ${promotedVersions.filter((v) => v !== currentVersion).map((v) => html`<button ?disabled=${this.busy} @click=${() => this.run(() => client.rollback(this.blueprintId, v))}>${t("⟲ rollback to {hash}", { hash: shortHash(v) })}</button>`)}
        </div>
      </details>
    `;
  }

  private async copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      this.copied = true;
      setTimeout(() => (this.copied = false), 1500);
    } catch {
      /* clipboard blocked — the link is still visible/selectable */
    }
  }

  private renderPublicLink() {
    const token = this.view?.publicToken;
    if (!token) {
      return html`<div class="row"><button ?disabled=${this.busy} @click=${() => this.run(() => client.publish(this.blueprintId))}>${t("Publish a public link →")}</button></div>`;
    }
    const url = `${location.origin}${publicPagePath(token)}`;
    return html`<div class="publink">
      <span>🔗</span>
      <a class="mono" href=${url} target="_blank" rel="noopener">${url}</a>
      <button @click=${() => this.copy(url)}>${this.copied ? t("copied ✓") : t("copy")}</button>
    </div>`;
  }

  render() {
    const prod = this.view?.production;
    return html`
      <div class="prod ${prod ? "live" : ""}">
        <span class="badge ${prod ? "pass" : ""}">${prod ? t("● PRODUCTION") : t("○ not in production")}</span>
        ${prod ? html`<span class="mono">${shortHash(prod.versionHash)}</span> <span class="sub muted">${t("via {action} by {actor}", { action: prod.action, actor: prod.actor })}</span>` : ""}
        <span style="flex:1"></span>
        <!-- An approver votes from outside this page: re-read the approvals when asked. -->
        <button ?disabled=${this.busy} title=${t("Re-read approvals and production")} @click=${() => this.run(async () => {})}>${t("↻ refresh")}</button>
      </div>
      ${prod ? this.renderPublicLink() : ""}
      ${this.err ? html`<p class="sub" style="color:var(--gx-red)">${this.err}</p>` : ""}
      ${this.renderReport()}
      ${this.renderApprovals()}
      ${this.renderPromotions()}
    `;
  }
}
