import {
  type ExecutionEnumerable,
  isReservedStream,
  iterateExecutionIds,
} from "@loom/event-runtime";
import type { WorkflowRuntime } from "@loom/workflow-runtime";

// ── Retiring the runs nothing is coming back for ─────────────────────────────
//
// Every execution genUI starts is consumed by the request that started it: the
// HTTP handler (or the Slack bot, or the MCP Apps server) awaits the run settling
// and THEN persists what it produced — the dashboard row, the checkpoint, the
// chat message. Flows write nothing to the app tables themselves, and no client
// can re-attach to an execution by id (a gate can be answered; a run cannot be
// re-joined). So when the process dies mid-run, the execution sits `running` in
// the durable log with nobody left to read its result.
//
// loom's answer is `recoverAbandoned` — re-drive the interrupted tail. For this
// architecture that is the wrong lever: a re-driven generation completes an
// execution nobody consumes, at the cost of the model calls it re-runs (and the
// free-tier quota they come out of). The right lever is `cancel()`: durable,
// audited (`EXECUTION_CANCELLED` carries the reason), fence-then-cancel so a
// zombie holder can no longer write, and free. The run stops reading as
// in-flight — which is what the census counts, what retention refuses to collect,
// and what a lease store would otherwise never learn about, because loom does not
// yet lease a whole run (loom #408): these are exactly the census's
// "no lease at all" band.
//
// What makes a run an orphan is a fact about the DEPLOYMENT, not the log, so the
// rule is injected:
//
//  • single node — an execution whose newest event predates this process's boot
//    cannot be owned by anything alive: there is no other process. Sound, with no
//    threshold to tune.
//  • clustered — a running execution may belong to another replica, so only
//    staleness can say. The threshold is generous relative to the longest gap a
//    healthy run leaves between events, which is ONE effect: a 60 s model call
//    with two retries (≈3 min), an MCP invoke, a 1 s sandbox eval. A gate does
//    not count — a parked run is `suspended`, and suspended runs are never
//    candidates.
//
// The predicate wrongly claiming a live run is the failure mode. `cancel` fences
// first, so a live holder's next append is rejected rather than racing: the log
// stays correct, and the run dies. That is why the clustered rule is a policy
// with headroom rather than a default anyone would call tight.

export interface OrphanCandidate {
  executionId: string;
  workflowId: string;
  /** Only ever `running` or `pending` — suspended and terminal runs never reach the rule. */
  status: string;
  /** Wall-clock ms of the newest folded event. */
  updatedAt: number;
  startedAt: number;
}

/** Decide whether a candidate is orphaned; return the reason to record, or undefined to leave it. */
export type OrphanRule = (candidate: OrphanCandidate) => string | undefined;

/**
 * Single-node rule: the newest event predates this process, and this process is
 * the only one there is. `bootAt` must be taken before anything could have
 * started an execution — main.ts captures it first thing.
 */
export function singleNodeRule(bootAt: number): OrphanRule {
  return (c) =>
    c.updatedAt < bootAt
      ? `retired by the orphan sweep: newest event (${new Date(c.updatedAt).toISOString()}) predates this process's boot on a single-node deployment`
      : undefined;
}

/**
 * Clustered rule: no event for `staleMs`. `now` is injectable so a test can
 * state the clock rather than sleep on it.
 */
export function clusteredRule(staleMs: number, now: () => number = Date.now): OrphanRule {
  if (!Number.isFinite(staleMs) || staleMs <= 0) {
    throw new Error(`clusteredRule: staleMs must be a positive number (got ${staleMs})`);
  }
  return (c) => {
    const idle = now() - c.updatedAt;
    return idle > staleMs
      ? `retired by the orphan sweep: no event for ${Math.round(idle / 1000)}s (threshold ${Math.round(staleMs / 1000)}s) under GENUI_CLUSTER=1`
      : undefined;
  };
}

export interface SweepOptions {
  runtime: WorkflowRuntime;
  /** The event store to enumerate; loom's Postgres store pages by keyset. */
  source: ExecutionEnumerable;
  rule: OrphanRule;
  /** Select and report; cancel nothing. */
  dryRun?: boolean;
  pageSize?: number;
  onRetired?: (executionId: string, reason: string) => void;
  onError?: (executionId: string, err: unknown) => void;
}

export interface SweepSummary {
  /** Executions enumerated (reserved control streams excluded). */
  scanned: number;
  /** Those `running`/`pending` — the ones the rule was asked about. */
  inFlight: number;
  /** Those the rule claimed. In a dry run, what WOULD be retired. */
  orphans: number;
  /** Cancellations that landed (0 in a dry run). */
  retired: number;
  /** Claimed by the rule, but `cancel` threw — left for the next sweep. */
  failed: number;
}

/**
 * One pass: enumerate, fold, ask the rule about every in-flight execution, and
 * cancel the ones it claims. Status is re-read by `cancel` itself, so a run that
 * settled between the fold and the decision is skipped rather than cancelled.
 *
 * Cost is O(executions in the log): every id is folded to learn its status, and
 * without retention the log holds every execution ever started (the tool-watch
 * cron alone adds one a minute). Fine once per boot; that is why the periodic
 * sweep is reserved for clustered deployments, where nothing else would ever
 * notice a replica that died.
 */
export async function sweepOrphans(options: SweepOptions): Promise<SweepSummary> {
  const summary: SweepSummary = { scanned: 0, inFlight: 0, orphans: 0, retired: 0, failed: 0 };
  for await (const executionId of iterateExecutionIds(options.source, options.pageSize)) {
    if (isReservedStream(executionId)) continue;
    summary.scanned++;
    const state = await options.runtime.loadState(executionId);
    if (state === null) continue;
    if (state.status !== "running" && state.status !== "pending") continue;
    summary.inFlight++;
    const reason = options.rule({
      executionId,
      workflowId: state.workflowId,
      status: state.status,
      updatedAt: state.updatedAt,
      startedAt: state.startedAt,
    });
    if (reason === undefined) continue;
    summary.orphans++;
    if (options.dryRun === true) continue;
    try {
      // `false` means it reached a terminal state since the fold — nothing to do,
      // and not a retirement: the count must say what this sweep changed.
      if (await options.runtime.cancel(executionId, reason)) {
        summary.retired++;
        options.onRetired?.(executionId, reason);
      }
    } catch (err) {
      summary.failed++;
      options.onError?.(executionId, err);
    }
  }
  return summary;
}

export interface SweeperOptions extends Omit<SweepOptions, "dryRun"> {
  /** Sweep again this often; 0 or undefined runs the boot sweep only. */
  everyMs?: number;
  log?: (message: string) => void;
}

/**
 * The boot sweep, plus (when asked) a periodic one. Overlapping sweeps are
 * skipped rather than queued — a pass slower than its interval is a fact worth
 * one log line, not a backlog. Returns a handle main.ts stops on shutdown.
 */
export function startOrphanSweeper(options: SweeperOptions): {
  /** Resolves when the boot sweep has finished (or failed, logged). */
  booted: Promise<SweepSummary | undefined>;
  stop(): void;
} {
  const log = options.log ?? (() => {});
  let running = false;
  const once = async (label: string): Promise<SweepSummary | undefined> => {
    if (running) {
      log(`orphan sweep (${label}) skipped — the previous sweep is still running`);
      return undefined;
    }
    running = true;
    const startedAt = Date.now();
    try {
      const s = await sweepOrphans({
        ...options,
        onRetired: (id, reason) => {
          log(`retired orphaned execution ${id} — ${reason}`);
          options.onRetired?.(id, reason);
        },
        onError: (id, err) => {
          log(`could not retire ${id}: ${String(err).slice(0, 200)}`);
          options.onError?.(id, err);
        },
      });
      log(
        `orphan sweep (${label}): ${s.scanned} scanned, ${s.inFlight} in flight, ${s.retired} retired${
          s.failed > 0 ? `, ${s.failed} FAILED` : ""
        } in ${Date.now() - startedAt}ms`
      );
      return s;
    } catch (err) {
      log(`orphan sweep (${label}) aborted: ${String(err).slice(0, 200)}`);
      return undefined;
    } finally {
      running = false;
    }
  };
  const booted = once("boot");
  const timer =
    options.everyMs !== undefined && options.everyMs > 0
      ? setInterval(() => void once("periodic"), options.everyMs)
      : undefined;
  timer?.unref();
  return {
    booted,
    stop: () => {
      if (timer !== undefined) clearInterval(timer);
    },
  };
}
