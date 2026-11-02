import type { LogLifecycle } from "@loom/workflow-runtime";
import {
  type RetentionSettings,
  type RetentionSummary,
  approvalEvidencePin,
  genuiRetentionPolicy,
  runRetentionPass,
} from "./retention";
import { appDb, loomDb } from "./store/db";
import { postgresApprovalOwnsExecution, postgresRetentionCandidates } from "./store/retentionStore";

/**
 * One retention pass over this deployment, shared by the server's schedule (main.ts) and the
 * operator's `pnpm loom:retention` (scripts/retention.ts) so what the operator previews is what the
 * server later applies. `lifecycle` is `app.lifecycle`: it carries the pins config.ts declares.
 */
export function appRetentionPass(
  lifecycle: Pick<LogLifecycle, "evaluate" | "applyRetention" | "pruneSnapshots">,
  settings: Pick<RetentionSettings, "ttlMs" | "keepLatest">,
  options: { apply: boolean; log?: (message: string) => void }
): () => Promise<RetentionSummary> {
  const policy = genuiRetentionPolicy(settings);
  const candidates = postgresRetentionCandidates(loomDb);
  const pin = approvalEvidencePin(postgresApprovalOwnsExecution(appDb));
  return () => {
    const now = Date.now();
    return runRetentionPass({
      lifecycle,
      policy,
      pin,
      apply: options.apply,
      now,
      candidates: candidates(now - policy.terminalTtlMs),
      onError: (id, err) =>
        options.log?.(`retention: could not process ${id}: ${String(err).slice(0, 200)}`),
    });
  };
}
