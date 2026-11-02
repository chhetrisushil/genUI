// ── Who may answer a human gate (the wizard / ask routes) ────────────────────
// `POST /api/wizards/respond` and `POST …/respond` take an executionId from the body and resume it
// on GATE_SIGNAL. GATE_SIGNAL is shared by every human gate, so without this check any signed-in
// user could push values into another user's parked run, or resume an `approval-<id>` promotion
// gate. Ownership is the `userId` the server itself put in the run's durable input at start
// (`runWorkflowSpec`'s context, also the run's principal); the kind is the id prefix the server
// minted, plus the dashboard for an ask. Pure over a loaded state, so it is unit-testable without
// the runtime.

export type RunKind = { wizard: true } | { ask: string };

interface RunLike {
  variables?: { _input?: unknown } | undefined;
}

interface RunInput {
  spec?: unknown;
  context?: { userId?: unknown; dashboardId?: unknown };
}

const inputOf = (state: RunLike | null | undefined): RunInput | undefined =>
  state?.variables?._input as RunInput | undefined;

/** A run-workflow run: its spec rides `_input` (an approval-gate run's input has none). */
export const isRunWorkflowRun = (state: RunLike | null | undefined): boolean =>
  inputOf(state)?.spec !== undefined;

/** The id prefix the server minted for this kind of run. */
const idMatches = (executionId: string, kind: RunKind): boolean =>
  "wizard" in kind ? executionId.startsWith("wiz-") : executionId.startsWith(`ask-${kind.ask}-`);

/** True only when `userId` started this run, and it is the kind (and dashboard) the route serves. */
export function ownsRun(
  state: RunLike | null | undefined,
  executionId: string,
  userId: string,
  kind: RunKind
): boolean {
  if (!idMatches(executionId, kind) || !isRunWorkflowRun(state)) return false;
  const ctx = inputOf(state)?.context;
  if (ctx?.userId !== userId) return false;
  return "ask" in kind ? ctx.dashboardId === kind.ask : true;
}
