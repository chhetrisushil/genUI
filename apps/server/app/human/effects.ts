// ── Human-in-the-loop gates ──────────────────────────────────────────────────
// A gate step parks the workflow DURABLY (ctx.suspend → SuspendError) until a
// matching resume delivers the human's response. The response is what ctx.suspend
// RETURNS, so it becomes the gate step's output and downstream steps can read it
// via {{steps.<gateId>.output.…}}. The suspension lives in the event log, so it
// survives a restart; the resume is addressed by the (deterministic) executionId
// and satisfied by eventType === GATE_SIGNAL. The gate is correlated by the step's
// id (SuspendCondition.correlationKey), so a stale resume can't hit the wrong gate.
//
// We use ctx.suspend directly rather than a HumanEffect step: a HumanEffect
// thrown from ctx.run parks correctly but does NOT round-trip the resume payload
// back as the step's output (the frame re-throws on replay). ctx.suspend is the
// primitive that returns the delivered payload (see loom's lifecycle tests and
// awaitChild), which is exactly what a gate response needs.

/** Resume eventType that satisfies a gate suspension. */
export const GATE_SIGNAL = "gate";

export type GateKind = "approval" | "clarification";
