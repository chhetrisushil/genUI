import {
  type ExecutionEnumerable,
  isReservedStream,
  iterateExecutionIds,
} from "@loomwork/event-runtime";
import type { Lease, LeaseStore } from "@loomwork/event-runtime";
import { type WorkflowRuntime, isHeuristicOwner } from "@loomwork/workflow-runtime";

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
// in-flight — which is what the census counts and what retention refuses to collect.
// (loom's heartbeat leases, ADR 0130 D11, now cover most runs; the sweep READS them as
// evidence below, but still cancels where loom's recovery would re-drive.)
//
// What makes a run an orphan is a fact about the DEPLOYMENT, not the log, so the
// rule is injected:
//
//  • single node — an execution whose newest event predates this process's boot
//    cannot be owned by anything alive: there is no other process. Sound, with no
//    threshold to tune.
//  • clustered — a running execution may belong to another replica, so the log alone cannot say.
//    The judgement uses the strongest evidence there is, in this order (leaseEvidenceRule):
//      1. a LIVE heartbeat lease (unexpired on the lease store's own clock) → NOT an orphan, however
//         long the run has been idle. A veto: it protects the slow-but-live run (a 4-minute model
//         call on another replica) that the staleness rule alone would wrongly claim.
//      2. an EXPIRED lease owned by a node whose leases are true evidence → abandoned: the driver
//         stopped saying it was alive for a full TTL. Cancelled at once, no 15-minute wait.
//      3. NO lease (or an expired one from a `onStoreError: "continue"` node, which proves nothing)
//         → fall back to staleness: no event for GENUI_ORPHAN_STALE_MS. This covers a driver that
//         died inside loom's lazy-acquire grace window (a fresh start leases only after ~10 s; see
//         config.ts) and any run started before leases existed. The threshold is generous relative
//         to the longest gap a healthy run leaves between events, which is ONE effect: a 60 s model
//         call with two retries (≈3 min), an MCP invoke, a 1 s sandbox eval. A gate does not count —
//         a parked run is `suspended`, and suspended runs are never candidates.
//    Without a heartbeat keeper (heartbeat disabled) there is no lease to read and the rule is the
//    staleness rule alone, as before.
//
// Invariants the lease path keeps (the sweep is concurrency control: it ends other processes' runs):
//
//  I1. Never cancel a run with an unexpired lease. The lease is read, and expiry judged against the
//      STORE's clock (`storeNow`, DB time), never this replica's — replica clock skew cannot turn a
//      live lease into an expired one.
//  I2. Fail closed. A lease read that throws is not "no lease": that run is reported and left, and
//      the first successful read after an outage opens a quiet period of one TTL in which an expired
//      lease is still not acted on (live drivers re-establish theirs first; a `renew` succeeds on an
//      expired-but-untaken row, so a driver that merely rode out the outage is not usurped). The
//      same discipline as loom's own `judgeLease`, which is not exported.
//  I3. Claim before cancel. Between reading an expired lease and fencing, another node could resume
//      the run and take the lease. So the sweep claims the lease itself (`claim`: loom's
//      `acquireDriverLease`, the same step `recoverAbandoned` takes before it fences). A live
//      owner makes the claim refuse and the run is left alone. A run THIS process drives holds
//      its own live lease, so I1 has already kept it.
//  I5. An expired lease alone is not enough: the run must also have had no event for
//      EXPIRED_IDLE_TTLS (2) lease TTLs (60 s by default). A live driver WITHOUT a lease (a
//      mixed-version rolling deploy, heartbeat off on one node, a row a failed cancel forgot) can sit
//      behind a stale expired row while it keeps writing events; "still writing" refutes the
//      evidence. 2 TTLs: a lease is already >= 1 TTL stale when it reads expired, so the floor adds
//      about a TTL of margin for event-clock vs. DB-clock skew while keeping the cancel to about a
//      minute, not 15. It is a floor, not a veto: a leaseless run in a single 60 s+ model call is the
//      residual (it is what the old rule risked at 15 min, now at 1 min, and only for runs with a
//      stale expired row). Evidence is also used ONLY when the keeper's leases are true evidence
//      (not `onStoreError: "continue"`) and the lease store is cluster-visible; else staleness alone.
//  I6. A claim whose cancel threw is forgotten (row left to expire), not released.
//  I7. A run THIS process drives is never claimed or cancelled by the lease path.
//  I4. Only ever `cancel` (which fences) — never re-drive. A claimed-then-cancelled run releases
//      the lease afterwards; a failed release just lets it expire.
//
// The predicate wrongly claiming a live run is the failure mode. `cancel` fences
// first, so a live holder's next append is rejected rather than racing: the log
// stays correct, and the run dies. That is why the clustered rule is a policy
// with headroom rather than a default anyone would call tight.

/** A claim on a run. `forget` (loom's `DriverLease`) leaves the row to expire instead of deleting it. */
export interface ClaimHold {
  release(): Promise<void>;
  forget?(): void;
}

export interface OrphanCandidate {
  executionId: string;
  workflowId: string;
  /** Only ever `running` or `pending` — suspended and terminal runs never reach the rule. */
  status: string;
  /** Wall-clock ms of the newest folded event. */
  updatedAt: number;
  startedAt: number;
}

/**
 * Decide whether a candidate is orphaned; return the reason to record, or undefined to leave it.
 * May be async (a lease read). A rule that THROWS is failing closed: the run is reported via
 * `onError`, counted `failed`, and left for the next sweep.
 */
export type OrphanRule = (
  candidate: OrphanCandidate
) => string | undefined | Promise<string | undefined>;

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

/**
 * The clustered policy for this runtime: lease evidence over the staleness rule when the runtime
 * has a heartbeat keeper (the lease is read through the keeper's own store), the staleness rule
 * alone when it does not. Returns the `rule` and `claim` for {@link sweepOrphans}.
 */
export function clusteredPolicy(
  runtime: WorkflowRuntime,
  staleMs: number
): Pick<SweepOptions, "rule" | "claim"> {
  const stale = clusteredRule(staleMs);
  const keeper = runtime.leaseKeeper;
  // loom's own gate (`defaultLeaseEvidence`, leaseEvidence.ts): "a lease expired" proves a driver is
  // gone only if this node's leases are true evidence (not `onStoreError: "continue"`) AND every
  // node reads the same lease table (`scope: "cluster"`). Otherwise staleness alone.
  if (keeper === undefined || keeper.heuristic || keeper.leaseStore.scope !== "cluster") {
    return { rule: stale };
  }
  return {
    rule: leaseEvidenceRule({
      leases: keeper.leaseStore,
      fallback: stale,
      quietMs: keeper.ttlMs,
      expiredIdleMs: EXPIRED_IDLE_TTLS * keeper.ttlMs,
    }),
    claim: async (id) => {
      // Never claim a run THIS process drives (loom's recoverAbandoned does the same): the keeper
      // answers TRUE for a lease its own owner holds, so the claim would not stop us cancelling our
      // own live handle. `drivesLocally` is @internal in loom (kernel-shared, used by
      // recoverAbandoned and the timer poll); no public equivalent exists. Pinned by a test.
      if (runtime.drivesLocally(id)) return null;
      return runtime.acquireDriverLease(id);
    },
  };
}

/**
 * An expired lease condemns a run only once the run has also been silent for this many TTLs.
 * See the header, invariant I5.
 */
export const EXPIRED_IDLE_TTLS = 2;

export interface LeaseEvidenceRuleOptions {
  /** The runtime's heartbeat lease store (`runtime.leaseKeeper.leaseStore`). Needs `get`. */
  leases: LeaseStore;
  /** Decides when there is no usable lease evidence: absent lease, or a heuristic owner's. */
  fallback: OrphanRule;
  /** Quiet period after a lease-store outage ends; pass the keeper's TTL. */
  quietMs: number;
  /**
   * An expired lease is evidence only if the run has had no event for at least this long (default
   * 0: immediately). Guards a live run driven WITHOUT a lease whose stale row is still around.
   */
  expiredIdleMs?: number;
  /** Wall clock for the idle floor (default `Date.now`). */
  now?: () => number;
  /** Monotonic clock for the quiet period (default `performance.now`). Injectable for tests. */
  monotonicNow?: () => number;
}

/**
 * Clustered rule with lease EVIDENCE (see the header): live lease → keep; expired lease → cancel;
 * no usable lease → `fallback` (the staleness rule). Fails closed on a store error (I2).
 */
export function leaseEvidenceRule(options: LeaseEvidenceRuleOptions): OrphanRule {
  const { leases, fallback, quietMs } = options;
  const expiredIdleMs = options.expiredIdleMs ?? 0;
  const wall = options.now ?? (() => Date.now());
  const mono = options.monotonicNow ?? (() => performance.now());
  if (leases.get === undefined || leases.storeNow === undefined) {
    // No `get`: cannot tell an absent lease from a live one. No `storeNow`: expiry could only be
    // judged on this replica's clock, which skew can flip (I1). Either way no usable evidence:
    // staleness alone, exactly as without leases.
    return fallback;
  }
  const get = leases.get.bind(leases);
  const storeClock = leases.storeNow.bind(leases);
  if (!Number.isFinite(quietMs) || quietMs < 0) {
    throw new Error(`leaseEvidenceRule: quietMs must be a non-negative number (got ${quietMs})`);
  }
  let erroredSinceOk = false;
  let quietUntil = Number.NEGATIVE_INFINITY;
  return async (c) => {
    let lease: Lease | null;
    let storeNow: number;
    try {
      lease = await get(c.executionId);
      storeNow = lease === null ? 0 : await storeClock();
    } catch (err) {
      erroredSinceOk = true;
      throw err;
    }
    if (erroredSinceOk) {
      erroredSinceOk = false;
      quietUntil = mono() + quietMs;
    }
    if (lease === null) return fallback(c);
    if (lease.expiresAt > storeNow) return undefined; // I1: a live driver vetoes everything
    if (isHeuristicOwner(lease.owner)) return fallback(c); // proves nothing
    if (mono() < quietUntil) return undefined; // I2: just back from an outage — wait
    if (wall() - c.updatedAt < expiredIdleMs) return undefined; // I5: still writing — not abandoned
    return `retired by the orphan sweep: its heartbeat lease (owner ${lease.owner}) expired ${Math.round(
      (storeNow - lease.expiresAt) / 1000
    )}s ago on the lease store's clock — the driver stopped renewing it under GENUI_CLUSTER=1`;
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
  /**
   * Taken on a run the rule claimed, BEFORE cancelling it (I3). `null` = a live owner holds it (or
   * this process drives it): leave the run alone. The hold is released after the cancel. Omit to
   * cancel on the rule alone (single node, or no heartbeat).
   */
  claim?: (executionId: string) => Promise<ClaimHold | null>;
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
  /** Claimed by the rule, but a live owner held (or this process drives) the run — left alone. */
  contended: number;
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
    contended: 0,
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
    let reason: string | undefined;
    try {
      reason = await options.rule({
        executionId,
        workflowId: state.workflowId,
        status: state.status,
        updatedAt: state.updatedAt,
        startedAt: state.startedAt,
      });
    } catch (err) {
      // The rule could not decide (a lease read failed): fail closed — leave the run, say so, and
      // keep it inside the next sweep's window.
      summary.failed++;
      leftBehind();
      options.onError?.(executionId, err);
      continue;
    }
    if (reason === undefined) {
      leftBehind();
      continue;
    }
    summary.orphans++;
    if (options.dryRun === true) continue;
    let hold: ClaimHold | null = null;
    let settled = false;
    try {
      if (options.claim !== undefined) {
        hold = await options.claim(executionId);
        if (hold === null) {
          summary.contended++;
          leftBehind();
          continue;
        }
      }
      // `false` means it reached a terminal state since the fold — nothing to do,
      // and not a retirement: the count must say what this sweep changed.
      if (await options.runtime.cancel(executionId, reason)) {
        summary.retired++;
        options.onRetired?.(executionId, reason);
      }
      settled = true;
    } catch (err) {
      summary.failed++;
      leftBehind();
      options.onError?.(executionId, err);
    } finally {
      // Cancelled (or nothing left to cancel): release. A claim whose cancel THREW is FORGOTTEN,
      // not released (I6): the row is left to expire, and an expired lease is the retry's
      // evidence — a deleted row would be "no lease", which proves nothing (loom's recoverAbandoned
      // does the same). A release that fails just lets the lease expire.
      if (hold !== null) {
        if (settled || hold.forget === undefined) await hold.release().catch(() => {});
        else hold.forget();
      }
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
          s.contended > 0 ? `, ${s.contended} held by a live owner` : ""
        }${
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
