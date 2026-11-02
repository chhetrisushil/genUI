import type { LogLifecycle } from "@loom/workflow-runtime";
import {
  DEFAULT_SCAN_BUDGET,
  type RetentionSettings,
  type RetentionSummary,
  approvalEvidencePin,
  genuiRetentionPolicy,
  nextCursor,
  runRetentionPass,
  scanCandidates,
} from "./retention";
import { appDb, loomDb } from "./store/db";
import {
  type CursorStore,
  postgresApprovalOwnsExecution,
  postgresRetentionCursor,
  postgresRetentionScan,
} from "./store/retentionStore";

/**
 * One retention pass over this deployment, shared by the server's schedule (main.ts) and the
 * operator's `pnpm loom:retention` (scripts/retention.ts) so what the operator previews is what the
 * server later applies. `lifecycle` is `app.lifecycle`: it carries the pins config.ts declares.
 *
 * - `scheduled: true` (the server): examines at most `DEFAULT_SCAN_BUDGET` executions, resuming from
 *   and saving the persisted cursor, so each pass is bounded and the log is covered over several.
 * - otherwise (the operator): walks the whole log from the start, touching no cursor. Both are capped
 *   at `settings.maxPerPass` deletions.
 */
export function appRetentionPass(
  lifecycle: Pick<LogLifecycle, "evaluate" | "applyRetention">,
  settings: Pick<RetentionSettings, "ttlMs" | "maxPerPass">,
  options: {
    apply: boolean;
    scheduled?: boolean;
    log?: (message: string) => void;
    cursor?: CursorStore;
  }
): () => Promise<RetentionSummary> {
  const policy = genuiRetentionPolicy(settings);
  const scan = postgresRetentionScan(loomDb);
  const pin = approvalEvidencePin(postgresApprovalOwnsExecution(appDb));
  const cursors =
    options.scheduled === true ? (options.cursor ?? postgresRetentionCursor(appDb)) : undefined;
  return async () => {
    const now = Date.now();
    const after = await cursors?.load();
    const stream = scanCandidates({
      scan,
      cutoffMs: now - policy.terminalTtlMs,
      ...(after !== undefined && { after }),
      ...(options.scheduled === true && { maxScanned: DEFAULT_SCAN_BUDGET }),
    });
    const summary = await runRetentionPass({
      lifecycle,
      policy,
      pin,
      apply: options.apply,
      maxReclaim: settings.maxPerPass,
      now,
      candidates: stream.ids,
      onError: (id, err) =>
        options.log?.(`retention: could not process ${id}: ${String(err).slice(0, 200)}`),
    });
    // Saved only after the pass ran to a stopping point: a throw above leaves the cursor where it was.
    if (cursors !== undefined) await cursors.save(nextCursor(summary, stream, after));
    return summary;
  };
}
