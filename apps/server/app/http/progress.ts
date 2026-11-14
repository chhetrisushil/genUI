import { msg } from "@genui/i18n";
import type { EventEnvelope } from "@loomwork/core";
import { BoundedMap } from "../boundedMap";
import { pushEvent } from "./sse";

// Staged generation progress: the durable log itself is the progress signal.
// The route registers an executionId before starting a flow; defineConfig's
// onEvent maps that execution's STEP_STARTED events to human-readable stages
// pushed over SSE ("Understanding intent → Composing layout → Wiring data").

interface Registration {
  userId: string;
  requestId: string;
}

// Bounded: `untrackExecution` is called when a generation SETTLES, so an execution
// that never settles — a crashed worker, a request abandoned before the flow
// finished — leaves an entry forever. In-flight generations are few (they are
// interactive and short), so a cap this far above the real concurrent count only
// ever sheds entries that were already abandoned.
const registry = new BoundedMap<string, Registration>(2_000);

export function trackExecution(executionId: string, userId: string, requestId: string): void {
  registry.set(executionId, { userId, requestId });
}

export function untrackExecution(executionId: string): void {
  const reg = registry.get(executionId);
  if (reg !== undefined) {
    // Terminal signal to the acting user's surfaces: the generation settled
    // (completed OR failed). On success the agent's reply already cleared the
    // progress bubble everywhere; this is what clears it on a FAILED generation,
    // where no agent chat_message or checkpoint_created is ever broadcast — so
    // without it the "Thinking…" text lingers on passive same-user surfaces.
    pushEvent(reg.userId, { kind: "generation_settled", requestId: reg.requestId });
  }
  registry.delete(executionId);
  lastStage.delete(executionId); // else this map grows one entry per execution
}

/**
 * Stages travel over SSE as English text, and each is `msg()`-marked so it lands in
 * the catalogue. The server cannot translate them itself — an SSE push has no
 * request to read a locale from, and the same execution may be watched from surfaces
 * in different languages — so the receiving client translates the value it gets.
 */
function stageFor(stepId: string): string | undefined {
  if (stepId.startsWith("generate")) return msg("Understanding intent & composing layout");
  if (stepId.startsWith("intent")) return msg("Understanding intent");
  if (stepId.startsWith("compose") || stepId.startsWith("refine")) return msg("Composing layout");
  if (stepId.startsWith("sample")) return msg("Wiring data sources");
  if (stepId.startsWith("vshape")) return msg("Validating data mappings");
  if (stepId.startsWith("repair") || stepId.startsWith("reshape"))
    return msg("Repairing data mapping");
  return undefined;
}

// Same reasoning as `registry` — this one already carried a comment saying it grows
// one entry per execution, with the delete as its only defence.
const lastStage = new BoundedMap<string, string>(2_000);

/** Resolve the tracked registration for an execution, walking up child-workflow
 * ancestors (childId = `<parentId>::<key>`). When generation runs through the
 * task DAG, the generate flow's steps fire under a child execution
 * (`gen-<id>::build_dashboard`), so progress is tracked against the parent. */
function resolveRegistration(executionId: string): { id: string; reg: Registration } | undefined {
  let id = executionId;
  for (;;) {
    const reg = registry.get(id);
    if (reg !== undefined) return { id, reg };
    const i = id.lastIndexOf("::");
    if (i < 0) return undefined;
    id = id.slice(0, i);
  }
}

export function onLoomEvent(event: EventEnvelope): void {
  if (event.eventType !== "STEP_STARTED") return;
  const resolved = resolveRegistration(event.executionId);
  if (resolved === undefined) return;
  const stepId = (event.payload as { stepId?: string })?.stepId ?? "";
  const stage = stageFor(stepId);
  // Dedup by the tracked (parent) id so child steps don't replay a stage.
  if (stage === undefined || lastStage.get(resolved.id) === stage) return;
  lastStage.set(resolved.id, stage);
  pushEvent(resolved.reg.userId, {
    kind: "generation_progress",
    requestId: resolved.reg.requestId,
    stage,
  });
}
