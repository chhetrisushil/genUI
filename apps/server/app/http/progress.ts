import type { EventEnvelope } from "@loom/core";
import { pushEvent } from "./sse";

// Staged generation progress: the durable log itself is the progress signal.
// The route registers an executionId before starting a flow; defineConfig's
// onEvent maps that execution's STEP_STARTED events to human-readable stages
// pushed over SSE ("Understanding intent → Composing layout → Wiring data").

interface Registration {
  userId: string;
  requestId: string;
}

const registry = new Map<string, Registration>();

export function trackExecution(executionId: string, userId: string, requestId: string): void {
  registry.set(executionId, { userId, requestId });
}

export function untrackExecution(executionId: string): void {
  registry.delete(executionId);
  lastStage.delete(executionId); // else this map grows one entry per execution
}

function stageFor(stepId: string): string | undefined {
  if (stepId.startsWith("generate")) return "Understanding intent & composing layout";
  if (stepId.startsWith("intent")) return "Understanding intent";
  if (stepId.startsWith("compose") || stepId.startsWith("refine")) return "Composing layout";
  if (stepId.startsWith("sample")) return "Wiring data sources";
  if (stepId.startsWith("vshape")) return "Validating data mappings";
  if (stepId.startsWith("repair") || stepId.startsWith("reshape")) return "Repairing data mapping";
  return undefined;
}

const lastStage = new Map<string, string>();

export function onLoomEvent(event: EventEnvelope): void {
  const reg = registry.get(event.executionId);
  if (!reg || event.eventType !== "STEP_STARTED") return;
  const stepId = (event.payload as { stepId?: string })?.stepId ?? "";
  const stage = stageFor(stepId);
  if (stage === undefined || lastStage.get(event.executionId) === stage) return;
  lastStage.set(event.executionId, stage);
  pushEvent(reg.userId, { kind: "generation_progress", requestId: reg.requestId, stage });
}
