import type { LogLifecycle } from "@loomwork/workflow-runtime";
import {
  DEFAULT_SCAN_BUDGET,
  MAX_STUCK_ABORTS,
  type RetentionSettings,
  type RetentionSummary,
  StuckWalkGuard,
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
  const guard = new StuckWalkGuard();
  const cursors =
    options.scheduled === true ? (options.cursor ?? postgresRetentionCursor(appDb)) : undefined;
  return async () => {
    const now = Date.now();
    const started = await cursors?.load();
    const stream = scanCandidates({
      scan,
      cutoffMs: now - policy.terminalTtlMs,
      ...(started !== undefined && { after: started }),
      ...(options.scheduled === true && { maxScanned: DEFAULT_SCAN_BUDGET }),
    });
    let summary: RetentionSummary;
    try {
      summary = await runRetentionPass({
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
    } catch (err) {
      if (cursors !== undefined) {
        // Every page before the failing one was fully handled: keep that progress, so the next pass
        // resumes AT the page that failed. After MAX_STUCK_ABORTS in a row there, skip past it.
        const at = stream.state.position;
        await cursors.save(at);
        const skip = guard.failed(at, err);
        if (skip !== undefined) {
          options.log?.(
            `retention: the walk is STUCK at cursor ${JSON.stringify(at ?? null)} (${MAX_STUCK_ABORTS} aborts in a row: ${String(err).slice(0, 200)}); skipping past ${JSON.stringify(skip.skipTo)}. Those executions are judged next cycle; the skip deletes nothing.`
          );
          await cursors.save(skip.skipTo);
        }
      }
      throw err;
    }
    guard.succeeded();
    // Saved only after the pass ran to a stopping point.
    if (cursors !== undefined) await cursors.save(nextCursor(summary, stream, started));
    return summary;
  };
}
