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
  /** EMPTY: the widget's question has no subject (an upstream returned no such row) — show "No data", never an error (Decision 18). */
  status: "SUCCESS" | "ERROR" | "REPAIRED" | "EMPTY";
  data?: CanonicalDataShape;
  /** The server's text for an ERROR (English; render `errorCode` through the catalogue instead). */
  error?: string;
  /** An ERROR's PUBLIC finding code (loom-ui's fixed codes) — `hydrationErrorText` keys it. */
  errorCode?: string;
}

export interface HydrationResponse {
  batchId: string;
  results: HydrationResult[];
}
