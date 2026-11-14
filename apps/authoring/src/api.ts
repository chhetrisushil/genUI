import { currentLocale } from "@genui/i18n/browser";
import type { CanonicalDataShape, CheckResult, Verdict } from "@genui/shared";
import type { Blueprint } from "@loomwork/blueprint-runtime";
// TYPES ONLY from the loom-ui main entry: its runtime reaches `node:crypto`, which a browser
// bundle must never carry (the authoring build asserts it). The browser-safe runtime pieces come
// from `@loomwork/ui-core/browser`, `@loomwork/ui-hydration/client` and `@loomwork/ui-renderer-lit`.
import type { Experience, ExperienceNode, Operation } from "@loomwork/ui-core";

// ── DTOs mirroring the server's authoring routes (apps/server/app/http/authoringRoutes.ts) ──
// Slice 6.2 / A5: the stored artifact is a loom-ui `Experience`; the client never sees a provider
// on the public side, and never sends a `prompt` (refine mints it server-side).

export type { Experience, ExperienceNode, Operation };

export interface LineageRecord {
  id: string;
  title: string;
  ownerId: string;
  genesisVersion: string;
  headVersion: string;
  /** A replay barrier VERSION hash (fork / rebase / merge). */
  forkedFrom?: string;
  sourceKind: string;
  createdAt: string;
  updatedAt: string;
  /** The head carries another lineage's id: it can be neither submitted nor promoted from here. */
  headForeign?: boolean;
}

export interface VersionSummary {
  versionHash: string;
  lineageId: string;
  parents: string[];
  sourceKind: string;
  author: string;
  createdAt: string;
}

export interface OperationRecord {
  id: string;
  blueprintId: string;
  seq: number;
  baseVersion: string;
  resultVersion: string;
  op: Operation;
  author: string;
  createdAt: string;
}

export interface BlueprintView {
  lineage: LineageRecord;
  head: Experience;
}

export interface IngestResult extends BlueprintView {
  fellBack: boolean;
  tokens: { input: number; output: number };
}

export interface GraphView {
  lineage: LineageRecord;
  versions: VersionSummary[];
  operations: OperationRecord[];
  /** Absent when `headForeign` and the head is another principal's: the view is redacted. */
  head?: Experience;
  nodeCount: number;
  headForeign: boolean;
}

export interface Finding {
  code: string;
  severity: string;
  message: string;
  nodeId?: string;
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  code?: string;
  finding?: Finding;
  versionHash?: string;
  head?: Experience;
  op?: OperationRecord;
}

export interface ScrubResult {
  atSeq: number;
  reconstructed: Experience;
  matchesStored: boolean;
  /** The STORED version at that barrier: the preview route can draw it. */
  storedVersion: string;
}

export interface RebaseResult {
  ok: boolean;
  error?: string;
  code?: string;
  conflictOpSeq?: number;
  blueprintId?: string;
  headVersion?: string;
}

export interface MergeConflict {
  kind: string;
  ref: string;
  detail: string;
}

export interface MergeResult {
  ok: boolean;
  conflicts: MergeConflict[];
  blueprintId?: string;
  versionHash?: string;
  partial?: Experience;
}

export interface UserInfo {
  id: string;
  name?: string;
}

/** What `GET …/preview` serves: the version compiled for the public audience plus samples. */
export interface PreviewPayload {
  versionHash: string;
  /** Approver preview only (`GET …/approvals/:id/preview`): echo it with the vote (ADR 0117). */
  viewDigest?: string;
  title: string;
  blueprint: Blueprint;
  /** The handles `POST …/hydrate` serves (the version's own bound providers). */
  inventory: { handles: { handle: string; priority: "P0" | "P1" | "P2" }[] };
  /** Preview-only synthetic handle -> a deterministic sample for an unbound data node. */
  samples: Record<string, CanonicalDataShape>;
}

/** What `GET /api/authoring/public/:token` serves. */
export interface PublicPayload {
  title: string;
  versionHash: string;
  blueprint: Blueprint;
  inventory: { handles: { handle: string; priority: "P0" | "P1" | "P2" }[] };
  data: Record<string, CanonicalDataShape>;
}

export interface HydrateResult {
  data: Record<string, CanonicalDataShape>;
  errors: Record<string, string>;
}

// ── Governance DTOs ──────────────────────────────────────────────────────────

export interface StoredReport {
  reportHash: string;
  blueprintId: string;
  versionHash: string;
  verdict: Verdict;
  checks: CheckResult[];
  warnings: number;
  createdBy: string;
  createdAt: string;
}

export interface VoteRecord {
  id: string;
  approvalId: string;
  approver: string;
  decision: "approve" | "reject";
  comment?: string;
  createdAt: string;
}

export interface ApprovalRecord {
  id: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  status: "pending" | "approved" | "rejected" | "superseded";
  requiredQuorum: number;
  approvers: string[];
  executionId: string;
  createdBy: string;
  createdAt: string;
  decidedAt?: string;
}

export interface PromotionRecord {
  id: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  approvalId: string;
  action: "promote" | "rollback";
  actor: string;
  createdAt: string;
  /** `uncarried`: the migration could not prove it; history only, never a rollback target. */
  migrationStatus?: "uncarried";
}

export interface GovernanceView {
  production?: PromotionRecord;
  headReport?: StoredReport;
  /** A pending approval carries the `viewDigest` a vote on it must echo. */
  approvals: (ApprovalRecord & { votes: VoteRecord[]; viewDigest?: string })[];
  promotions: PromotionRecord[];
  publicToken?: string;
  /** The head carries another lineage's id: it can be neither submitted nor promoted from here. */
  headForeign: boolean;
}

/** One approval awaiting the caller (`GET …/approvals?pendingFor=me`). */
export interface InboxItem {
  approvalId: string;
  lineageId: string;
  lineageTitle: string;
  versionHash: string;
  creatorName: string;
  createdAt: string;
  quorum: number;
  votes: { approver: string; decision: "approve" | "reject" }[];
}

export interface InboxPage {
  items: InboxItem[];
  /** Pass back as `after` for the next page; absent on the last. */
  next?: string;
}

export interface SubmitResult {
  ok: boolean;
  error?: string;
  report: StoredReport;
  approval?: ApprovalRecord;
}

export interface VoteResult {
  status: ApprovalRecord["status"];
  votes: VoteRecord[];
}

/** A failed request, carrying the HTTP status so a caller can tell a 401 from an outage. */
export class AuthoringApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/** Transport client — Bearer-token auth, same scheme as the studio's GenUIClient. */
export class AuthoringClient {
  private token: string | undefined;

  constructor(private readonly baseUrl: string = "") {}

  get authed(): boolean {
    return this.token !== undefined;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        // A blueprint's generated text is translated server-side, so the request
        // has to say which language the preview should come back in.
        "accept-language": currentLocale(),
        ...(this.token !== undefined && { authorization: `Bearer ${this.token}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const data = text.length > 0 ? JSON.parse(text) : {};
    // A 422 from `/op` is a typed refusal ({ ok:false, error }) the caller shows; every other
    // failure is an error.
    if (!res.ok && !(res.status === 422 && typeof (data as { ok?: unknown }).ok === "boolean"))
      throw new AuthoringApiError(
        (data as { error?: string }).error ?? `${res.status} ${method} ${path}`,
        res.status
      );
    return data as T;
  }

  async listUsers(): Promise<UserInfo[]> {
    const r = await this.request<{ users: UserInfo[] }>("GET", "/api/users");
    return r.users;
  }

  /** Which sign-in the server expects (public; no token needed). */
  async authMode(): Promise<"open" | "password"> {
    try {
      const r = await this.request<{ authMode?: string }>("GET", "/api/auth/mode");
      return r.authMode === "password" ? "password" : "open";
    } catch (err) {
      // ONLY a 404 means an older server without the endpoint (the demo picker). Anything else
      // (a 5xx, a network blip) is not evidence of open mode: let the caller show it.
      if (err instanceof AuthoringApiError && err.status === 404) return "open";
      throw err;
    }
  }

  /** `password` is sent in the request body only when given (password mode); never retained. */
  async login(userId: string, password?: string): Promise<UserInfo> {
    const r = await this.request<{ token: string; user: UserInfo }>("POST", "/api/auth/login", {
      userId,
      ...(password !== undefined && password !== "" && { password }),
    });
    this.token = r.token;
    return r.user;
  }

  /** Revoke the token server-side (best effort) and forget it. */
  async logout(): Promise<void> {
    const revoking = this.token;
    try {
      if (revoking !== undefined) await this.request("POST", "/api/auth/logout", {});
    } catch {
      /* the token is forgotten locally either way; expiry bounds it server-side */
    } finally {
      // A re-login that finished while the revoke was in flight owns a NEW token: keep it.
      if (this.token === revoking) this.token = undefined;
    }
  }

  listBlueprints(): Promise<{ blueprints: LineageRecord[] }> {
    return this.request("GET", "/api/authoring/blueprints");
  }
  createBlueprint(title: string): Promise<BlueprintView> {
    return this.request("POST", "/api/authoring/blueprints", { title });
  }
  ingest(body: {
    kind: "figma" | "prd" | "prompt" | "screenshot";
    title?: string;
    figma?: unknown;
    text?: string;
    imageBase64?: string;
    mimeType?: string;
  }): Promise<IngestResult> {
    return this.request("POST", "/api/authoring/ingest", body);
  }
  graph(id: string): Promise<GraphView> {
    return this.request("GET", `/api/authoring/blueprints/${id}`);
  }
  getVersion(hash: string): Promise<Experience> {
    return this.request("GET", `/api/authoring/versions/${encodeURIComponent(hash)}`);
  }
  /** The canvas payload for a version of this lineage (default: the head), in the active locale. */
  preview(id: string, versionHash?: string): Promise<PreviewPayload> {
    const q = new URLSearchParams({ locale: currentLocale() });
    if (versionHash !== undefined) q.set("version", versionHash);
    return this.request("GET", `/api/authoring/blueprints/${id}/preview?${q}`);
  }
  applyOp(id: string, op: Operation, expectedHead?: string): Promise<ApplyResult> {
    return this.request("POST", `/api/authoring/blueprints/${id}/op`, {
      op,
      ...(expectedHead && { expectedHead }),
    });
  }
  refine(
    id: string,
    instruction: string
  ): Promise<{
    ok: boolean;
    error?: string;
    summary?: string;
    versionHash?: string;
    head?: Experience;
    opCount?: number;
  }> {
    return this.request("POST", `/api/authoring/blueprints/${id}/refine`, { instruction });
  }
  fork(id: string, atVersion?: string, title?: string): Promise<BlueprintView> {
    return this.request("POST", `/api/authoring/blueprints/${id}/fork`, {
      ...(atVersion && { atVersion }),
      ...(title && { title }),
    });
  }
  scrub(id: string, uptoSeq?: number): Promise<ScrubResult> {
    return this.request(
      "POST",
      `/api/authoring/blueprints/${id}/scrub`,
      uptoSeq === undefined ? {} : { uptoSeq }
    );
  }
  rebase(id: string, ontoVersion: string, title?: string): Promise<RebaseResult> {
    return this.request("POST", `/api/authoring/blueprints/${id}/rebase`, {
      ontoVersion,
      ...(title && { title }),
    });
  }
  merge(ourVersion: string, theirVersion: string, title?: string): Promise<MergeResult> {
    return this.request("POST", "/api/authoring/merge", {
      ourVersion,
      theirVersion,
      ...(title && { title }),
    });
  }

  // ── Governance ──────────────────────────────────────────────────────────────
  governance(id: string): Promise<GovernanceView> {
    return this.request("GET", `/api/authoring/blueprints/${id}/governance`);
  }
  presubmit(id: string, versionHash?: string): Promise<StoredReport> {
    return this.request(
      "POST",
      `/api/authoring/blueprints/${id}/presubmit`,
      versionHash ? { versionHash } : {}
    );
  }
  submitApproval(
    id: string,
    opts: { versionHash?: string; quorum?: number; approvers?: string[] } = {}
  ): Promise<SubmitResult> {
    return this.request("POST", `/api/authoring/blueprints/${id}/approvals`, opts);
  }
  /** Whether the server lets an approver vote on their own request (GENUI_ALLOW_SELF_APPROVAL=1). */
  async selfApprovalAllowed(): Promise<boolean> {
    const r = await this.request<{ selfApprovalAllowed: boolean }>("GET", "/api/authoring/policy");
    return r.selfApprovalAllowed === true;
  }
  /** The pending approvals the caller may vote on, newest first (keyset-paged). */
  pendingApprovals(opts: { limit?: number; after?: string } = {}): Promise<InboxPage> {
    const q = new URLSearchParams({ pendingFor: "me" });
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.after !== undefined) q.set("after", opts.after);
    return this.request("GET", `/api/authoring/approvals?${q}`);
  }
  /** The version an approval binds, drawn for the approver (who need not own the lineage). */
  approvalPreview(approvalId: string): Promise<PreviewPayload> {
    const q = new URLSearchParams({ locale: currentLocale() });
    return this.request(
      "GET",
      `/api/authoring/approvals/${encodeURIComponent(approvalId)}/preview?${q}`
    );
  }
  /**
   * `viewDigest` is what the approver was SHOWN (the preview's / the governance row's); the server
   * refuses (409) a vote whose digest no longer matches the stored artifact, and a missing one (400).
   */
  vote(
    approvalId: string,
    decision: "approve" | "reject",
    viewDigest: string,
    comment?: string
  ): Promise<VoteResult> {
    return this.request("POST", `/api/authoring/approvals/${approvalId}/vote`, {
      decision,
      viewDigest,
      ...(comment && { comment }),
    });
  }
  // ── Live-data hydration ─────────────────────────────────────────────────────
  compatibleTools(
    component: string
  ): Promise<{ tools: { name: string; description: string; builtin: boolean }[] }> {
    return this.request("GET", `/api/authoring/tools?component=${encodeURIComponent(component)}`);
  }
  bindTool(
    id: string,
    nodeId: string,
    toolName: string
  ): Promise<{
    ok: boolean;
    error?: string;
    handle?: string;
    versionHash?: string;
    generated?: boolean;
  }> {
    return this.request("POST", `/api/authoring/blueprints/${id}/bind-tool`, { nodeId, toolName });
  }
  hydrate(id: string, versionHash?: string): Promise<HydrateResult> {
    return this.request(
      "POST",
      `/api/authoring/blueprints/${id}/hydrate`,
      versionHash ? { versionHash } : {}
    );
  }
  promote(id: string, versionHash: string): Promise<{ production: PromotionRecord }> {
    return this.request("POST", `/api/authoring/blueprints/${id}/promote`, { versionHash });
  }
  rollback(id: string, versionHash: string): Promise<{ production: PromotionRecord }> {
    return this.request("POST", `/api/authoring/blueprints/${id}/rollback`, { versionHash });
  }
  publish(id: string): Promise<{ token: string }> {
    return this.request("POST", `/api/authoring/blueprints/${id}/publish`, {});
  }
}

export const client = new AuthoringClient();
