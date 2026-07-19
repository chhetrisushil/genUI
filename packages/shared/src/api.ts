import type { CanonicalDataShape } from "./data.js";
import type { HydrationPriority, PublicLayoutSchema } from "./layout.js";

/** Request/response contracts for every HTTP endpoint. */

export interface LoginRequest {
  userId: string;
}
export interface LoginResponse {
  token: string;
  user: UserInfo;
}
export interface UserInfo {
  id: string;
  name: string;
  allowedRegions: string[];
}

export type DashboardStatus = "draft" | "saved";

export interface DashboardSummary {
  id: string;
  title: string;
  status: DashboardStatus;
  ownerId: string;
  updatedAt: string;
  checkpointCount: number;
}

export interface DashboardDetail {
  layout: PublicLayoutSchema;
  meta: DashboardSummary & {
    currentCheckpointId: string;
    forkedFrom?: string;
  };
}

export interface GenerateRequest {
  prompt: string;
}
export interface GenerateResponse {
  dashboardId: string;
  layout: PublicLayoutSchema;
  agentSummary: string;
}

export interface RefineRequest {
  prompt: string;
}
export interface RefineResponse {
  layout: PublicLayoutSchema;
  checkpointId: string;
  agentSummary: string;
}

/** LLM-free visual edits from the canvas editor. */
export type LayoutOp =
  | { op: "move"; componentId: string; x: number; y: number }
  | { op: "resize"; componentId: string; x: number; y: number; w: number; h: number }
  | { op: "configure"; componentId: string; config: Record<string, unknown>; title?: string; priority?: HydrationPriority }
  | { op: "remove"; componentId: string };

export interface PatchLayoutRequest {
  ops: LayoutOp[];
  label: string;
}
export interface PatchLayoutResponse {
  layout: PublicLayoutSchema;
  checkpointId: string;
}

export interface HydrateRequest {
  dashboardId: string;
  /** Share-token hydration for live shared views. */
  shareToken?: string;
  batchId: string;
  requests: { componentId: string; opaqueHandle: string; priority: HydrationPriority }[];
}

export type CheckpointKind =
  | "generate"
  | "prompt"
  | "visual"
  | "repair"
  | "fork"
  | "restore";

export interface CheckpointInfo {
  id: string;
  seq: number;
  kind: CheckpointKind;
  label: string;
  createdAt: string;
}

export interface CheckpointDetail extends CheckpointInfo {
  layout: PublicLayoutSchema;
}

export type ShareMode = "live" | "snapshot";

export interface ShareRequest {
  mode: ShareMode;
}
export interface ShareResponse {
  token: string;
  url: string;
  mode: ShareMode;
}

export interface SharedViewResponse {
  layout: PublicLayoutSchema;
  mode: ShareMode;
  sharedBy: string;
  sharedAt: string;
  /** Present for snapshot shares: frozen handle → shape payloads. */
  data?: Record<string, CanonicalDataShape>;
}

export interface ForkResponse {
  dashboardId: string;
}

export type NotificationType =
  | "tool_discovered"
  | "tool_changed"
  | "tool_removed"
  | "drift_repaired";

export interface NotificationInfo {
  id: string;
  type: NotificationType;
  payload: Record<string, unknown>;
  createdAt: string;
  read: boolean;
}

/** SSE frames pushed on /api/events. */
export type ServerEvent =
  | { kind: "notification"; notification: NotificationInfo }
  | { kind: "checkpoint_created"; dashboardId: string; checkpoint: CheckpointInfo }
  | { kind: "generation_progress"; requestId: string; stage: string };
