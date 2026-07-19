import type { CanonicalDataShape } from "./data.js";
import type { HydrationPriority } from "./layout.js";

/** A batched hydration request assembled by the headless SDK (vision §7.2). */
export interface HydrationManifest {
  blueprintId: string;
  batchId: string;
  requests: {
    componentId: string;
    opaqueHandle: string;
    priority: HydrationPriority;
  }[];
}

export interface HydrationResult {
  componentId: string;
  opaqueHandle: string;
  status: "SUCCESS" | "ERROR" | "REPAIRED";
  data?: CanonicalDataShape;
  error?: string;
}

export interface HydrationResponse {
  batchId: string;
  results: HydrationResult[];
}
