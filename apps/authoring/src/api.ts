import { currentLocale } from "@genui/i18n/browser";
import type {
  Blueprint,
  CanonicalDataShape,
  CheckResult,
  LayoutNode,
  MergeConflict,
  Operation,
  ProviderSpec,
  Verdict,
} from "@genui/shared";

// ── DTOs mirroring the server's authoring service (apps/server/app/services/blueprints.ts) ──

export type SourceKind = Blueprint["meta"]["sourceKind"];

export interface LineageRecord {
  id: string;
  title: string;
  ownerId: string;
  genesisVersion: string;
  headVersion: string;
  forkedFrom?: string;
  sourceKind: SourceKind;
  createdAt: string;
  updatedAt: string;
}

export interface VersionSummary {
  versionHash: string;
  blueprintId: string;
  parents: string[];
  sourceKind: SourceKind;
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
  head: Blueprint;
}

export interface IngestResult {
  lineage: LineageRecord;
  head: Blueprint;
  fellBack: boolean;
  tokens: { input: number; output: number };
}

export interface GraphView {
  lineage: LineageRecord;
  versions: VersionSummary[];
  operations: OperationRecord[];
  head: Blueprint;
  nodeCount: number;
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  versionHash?: string;
  head?: Blueprint;
  op?: OperationRecord;
}

export interface ScrubResult {
  atSeq: number;
  reconstructed: Blueprint;
  matchesStored: boolean;
  storedVersion: string;
}

export interface RebaseResult {
  ok: boolean;
  error?: string;
  conflictOpSeq?: number;
  blueprintId?: string;
  headVersion?: string;
}

export interface MergeResult {
  ok: boolean;
  conflicts: MergeConflict[];
  blueprintId?: string;
  versionHash?: string;
  partial?: { layout: LayoutNode; providers: Record<string, ProviderSpec> };
}

export interface UserInfo {
  id: string;
  name?: string;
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
  status: "pending" | "approved" | "rejected";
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
  approvals: (ApprovalRecord & { votes: VoteRecord[] })[];
  promotions: PromotionRecord[];
  publicToken?: string;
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
    if (!res.ok)
      throw new Error((data as { error?: string }).error ?? `${res.status} ${method} ${path}`);
    return data as T;
  }

  async listUsers(): Promise<UserInfo[]> {
    const r = await this.request<{ users: UserInfo[] }>("GET", "/api/users");
    return r.users;
  }

  async login(userId: string): Promise<UserInfo> {
    const r = await this.request<{ token: string; user: UserInfo }>("POST", "/api/auth/login", {
      userId,
    });
    this.token = r.token;
    return r.user;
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
  getVersion(hash: string): Promise<Blueprint> {
    return this.request("GET", `/api/authoring/versions/${hash}`);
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
    head?: Blueprint;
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
  vote(approvalId: string, decision: "approve" | "reject", comment?: string): Promise<VoteResult> {
    return this.request("POST", `/api/authoring/approvals/${approvalId}/vote`, {
      decision,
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
    opaqueHandle?: string;
    versionHash?: string;
    generated?: boolean;
  }> {
    return this.request("POST", `/api/authoring/blueprints/${id}/bind-tool`, { nodeId, toolName });
  }
  hydrate(
    id: string,
    versionHash?: string
  ): Promise<{ data: Record<string, CanonicalDataShape>; errors: Record<string, string> }> {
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
