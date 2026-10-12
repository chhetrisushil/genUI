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

// ── Incremental: only what changed since the last complete sweep ─────────────
//
// A full pass folds EVERY execution in the log, and the log only grows (no retention): measured
// on a 58k-execution log, 42–46 s alone and 163 s beside an e2e suite. Almost all of that is
// settled runs a previous sweep already looked at. So a complete sweep leaves a WATERMARK, and the
// next one examines only the executions with an event at or after it.
//
// Why that is complete. An execution that is in flight at sweep N and has had no event since the
// watermark W of sweep N-1 was in that same state for the whole of sweep N-1 (W is never later
// than the sweep's start), so — by induction, from a first sweep that enumerated everything — sweep
// N-1 examined it, found it in flight, and did not retire it. But every in-flight execution a sweep
// leaves behind pulls W down to its own newest event, so its newest event is >= W: a
// contradiction. Hence every candidate of sweep N has an event at or after W, and the touched set
// is all sweep N needs. A suspended run comes back only through a new event; a failed one is
// re-driven only through a new event. Nothing changes state silently.
//
// What makes it hold in practice: `W = min(sweep start, newest event of every in-flight run it
// left)`, saved only by a sweep that ran to the end and was not a dry run; event timestamps are
// writers' wall clocks, so the query reaches back `skewMs` further. No watermark (a fresh
// database, a truncated app schema) means a full pass — which then writes the first one.

/** Where an incremental sweep reads what changed, and keeps how far the last complete one got. */
export interface SweepWatermark {
  /** The watermark the last COMPLETE sweep saved, in wall-clock ms; undefined → a full pass. */
  load(): Promise<number | undefined>;
  save(watermarkMs: number): Promise<void>;
  /** Every execution with an event whose timestamp is at or after `sinceMs`. */
  touchedSince(sinceMs: number): AsyncIterable<string>;
  /**
   * Insurance against a hole the induction above cannot see (a fold that kept failing, a run the
   * watermark floor let go of, a bug): how far the last FULL pass is behind. Optional; without it
   * every sweep after the first is incremental, as before.
   */
  loadFullPass?(): Promise<FullPassState | undefined>;
  saveFullPass?(state: FullPassState): Promise<void>;
}

/** When the last full pass ran, and how many incremental sweeps have completed since. */
export interface FullPassState {
  atMs: number;
  incrementalsSince: number;
}

/** Every Nth completed sweep is a full pass (the first of them). */
export const DEFAULT_FULL_EVERY = 10;
/** ... and so is any sweep when the last full pass is older than this. */
export const DEFAULT_FULL_MAX_AGE_MS = 7 * 24 * 3_600_000;

/** How far before the watermark the touched-set query reaches: tolerated writer clock skew. */
export const DEFAULT_SKEW_MS = 10 * 60_000;
/** Executions examined between two yields. */
export const DEFAULT_BATCH_SIZE = 100;

export interface SweepOptions {
  runtime: WorkflowRuntime;
  /** The event store to enumerate; loom's Postgres store pages by keyset. */
  source: ExecutionEnumerable;
  rule: OrphanRule;
  /** Select and report; cancel nothing (and never move the watermark). */
  dryRun?: boolean;
  pageSize?: number;
  /** When given, examine only what changed since the last complete sweep (see above). */
  watermark?: SweepWatermark;
  /** Default {@link DEFAULT_SKEW_MS}. */
  skewMs?: number;
  /** A full pass every this many sweeps (default {@link DEFAULT_FULL_EVERY}). */
  fullEvery?: number;
  /**
   * A full pass when the last one is older than this (default {@link DEFAULT_FULL_MAX_AGE_MS}); also
   * the furthest back a run the sweep leaves behind may hold the watermark, so one run whose fold
   * or cancel never succeeds cannot pin it forever — the full pass is what revisits it.
   */
  fullMaxAgeMs?: number;
  /**
   * Executions examined between two yields to the event loop (default {@link DEFAULT_BATCH_SIZE}).
   * The sweep is SERIAL — one fold at a time, so it never holds more than one pool connection —
   * and it gives way after every batch so serving traffic is never queued behind a run of folds.
   */
  batchSize?: number;
  /** Pause after each batch, in ms (default 0: a bare yield). Caps the sweep's duty cycle. */
  pauseMs?: number;
  /** Injectable clock for the watermark (default `Date.now`). */
  now?: () => number;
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
  /** Executions whose fold threw — skipped (not retired), reported once each via `onError`. */
  unreadable: number;
  /** `full`: every execution in the log; `incremental`: only those touched since the watermark. */
  mode: "full" | "incremental";
}

const yieldFor = (ms: number): Promise<void> =>
  new Promise((resolve) => (ms > 0 ? setTimeout(resolve, ms) : setImmediate(resolve)));

/**
 * One pass: enumerate, fold, ask the rule about every in-flight execution, and
 * cancel the ones it claims. Status is re-read by `cancel` itself, so a run that
 * settled between the fold and the decision is skipped rather than cancelled.
 *
 * Without a watermark the cost is O(executions in the log): every id is folded to
 * learn its status, and without retention the log holds every execution ever
 * started (the tool-watch cron alone adds one a minute). With one, it is
 * O(executions touched since the last complete sweep).
 */
export async function sweepOrphans(options: SweepOptions): Promise<SweepSummary> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const pauseMs = options.pauseMs ?? 0;
  const fullEvery = Math.max(1, options.fullEvery ?? DEFAULT_FULL_EVERY);
  const maxAgeMs = options.fullMaxAgeMs ?? DEFAULT_FULL_MAX_AGE_MS;
  const saved = await options.watermark?.load();
  const passState = saved === undefined ? undefined : await options.watermark?.loadFullPass?.();
  // A watermark with no recorded full pass (written before this existed) counts as a full pass at
  // the watermark: its age is a fact, and a fully stale one is simply revisited.
  const last: FullPassState = passState ?? { atMs: saved ?? startedAt, incrementalsSince: 0 };
  const dueFull =
    options.watermark?.saveFullPass !== undefined &&
    (last.incrementalsSince + 1 >= fullEvery || startedAt - last.atMs > maxAgeMs);
  const previous = dueFull ? undefined : saved;
  const ids: AsyncIterable<string> =
    options.watermark !== undefined && previous !== undefined
      ? options.watermark.touchedSince(previous - (options.skewMs ?? DEFAULT_SKEW_MS))
      : iterateExecutionIds(options.source, options.pageSize);
  const summary: SweepSummary = {
    scanned: 0,
    inFlight: 0,
    orphans: 0,
    retired: 0,
    failed: 0,
    unreadable: 0,
    mode: previous !== undefined ? "incremental" : "full",
  };
  // The next watermark: never later than this sweep's start, and never later than the newest
  // event of an in-flight run this sweep leaves behind (declined by the rule, or a failed cancel).
  let low = startedAt;
  let sinceYield = 0;
  for await (const executionId of ids) {
    if (isReservedStream(executionId)) continue;
    if (++sinceYield >= batchSize) {
      sinceYield = 0;
      await yieldFor(pauseMs);
    }
    summary.scanned++;
    let state: Awaited<ReturnType<WorkflowRuntime["loadState"]>>;
    try {
      state = await options.runtime.loadState(executionId);
    } catch (err) {
      // One execution that cannot be folded must not abort the sweep (an abort saves nothing and
      // pins the watermark). Skip it and say so once; the next full pass tries it again.
      summary.unreadable++;
      options.onError?.(executionId, err);
      continue;
    }
    if (state === null) continue;
    if (state.status !== "running" && state.status !== "pending") continue;
    summary.inFlight++;
    // Capped: a run that is never retired must not hold the watermark back for ever.
    const leftBehind = (): void => {
      low = Math.min(low, Math.max(state.updatedAt, startedAt - maxAgeMs));
    };
    const reason = options.rule({
      executionId,
      workflowId: state.workflowId,
      status: state.status,
      updatedAt: state.updatedAt,
      startedAt: state.startedAt,
    });
    if (reason === undefined) {
      leftBehind();
      continue;
    }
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
      leftBehind();
      options.onError?.(executionId, err);
    }
  }
  // Only a sweep that ran to the end (an abort throws past this) and changed what it claimed may
  // say how far coverage reaches.
  if (options.watermark !== undefined && options.dryRun !== true) {
    await options.watermark.save(low);
    await options.watermark.saveFullPass?.(
      summary.mode === "full" || previous === undefined
        ? { atMs: startedAt, incrementalsSince: 0 }
        : { atMs: last.atMs, incrementalsSince: last.incrementalsSince + 1 }
    );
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
          log(`could not read or retire ${id}: ${String(err).slice(0, 200)}`);
          options.onError?.(id, err);
        },
      });
      log(
        `orphan sweep (${label}, ${s.mode}): ${s.scanned} scanned, ${s.inFlight} in flight, ${s.retired} retired${
          s.failed > 0 ? `, ${s.failed} FAILED` : ""
        }${s.unreadable > 0 ? `, ${s.unreadable} UNREADABLE` : ""} in ${Date.now() - startedAt}ms`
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
