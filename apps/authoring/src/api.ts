import type { Blueprint, LayoutNode, MergeConflict, Operation, ProviderSpec } from "@genui/shared";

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
}

export const client = new AuthoringClient();
