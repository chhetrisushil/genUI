import { isReservedStream } from "@loom/event-runtime";
import { type PinPredicate, type RetentionPolicy, retentionPolicy } from "@loom/workflow-runtime";
import type { LogLifecycle } from "@loom/workflow-runtime";

// ── Retention: what the durable log may forget, and what it must never ───────────────────────────
//
// loom's Postgres event log only grows: every execution genUI ever started is still in it. loom
// (ADR 0145) gives an app one validated policy value and the passes that consume it; nothing runs
// them on a timer. This module is genUI's half: the policy, the pins, one pass, and the schedule.
//
// OFF BY DEFAULT. `GENUI_RETENTION_TTL` unset means no policy exists and nothing is ever deleted —
// the process behaves exactly as it did before this module.
//
// ── What genUI reads from the log after an execution ends ────────────────────────────────────────
//
// Every run's result is consumed by the request that started it, which awaits the run settling
// (see orphans.ts), and a dashboard, checkpoint, chat message, version or experiment is a ROW in
// genUI's own `app.*` tables — none of them is a pointer into the log. So a terminal execution is,
// for the product, dead weight once that request has returned. Three things are the exception:
//
//  1. APPROVAL EVIDENCE. `approval-<id>` runs park on the approval gate; the resume that settles one
//     appends the kernel's `APPROVAL_GRANTED` — the durable record of WHO approved a promotion
//     (K12.2). `app.approvals.execution_id` points at it. The votes table records ballots, but the
//     authenticated grant exists only in the log, so it is an audit record: PINNED, forever.
//     Kernel event kinds cannot be declared in `pinnedEventTypes` / `pinByEventTypes` (loom refuses
//     them: compaction keeps app evidence, not kernel facts), so the pin is an execution predicate.
//  2. A child a parked parent awaits. A capability child that has finished while its parent is still
//     suspended on it is read by the supervisor to resume the parent. loom's `pinParkedChildren`
//     covers it; config.ts registers the supervisor with `app.supervise`.
//  3. A parked run is never terminal, so retention never considers it (`not-terminal`).
//
// The loom CLI's `retention run` builds its OWN LogLifecycle from the stores, WITHOUT this app's pins
// (it cannot know them). Do not run it against a genUI database: it would delete approval evidence.
// `pnpm loom:retention` runs this module's pass over the app's own lifecycle instead.

/** The execution id `services/governance.ts` gives an approval gate: `approval-<approvalId>`. */
export const APPROVAL_EXECUTION_PREFIX = "approval-";

/** A terminal run is read by the request that awaited it for at most a few minutes (settle: 5 min). */
export const MIN_TTL_MS = 3_600_000;
/** Snapshots kept per execution unless `GENUI_RETENTION_SNAPSHOTS_KEEP` says otherwise. */
export const DEFAULT_KEEP_LATEST = 2;
/** How often the sweep re-runs unless `GENUI_RETENTION_SWEEP_MS` says otherwise. */
export const DEFAULT_SWEEP_MS = 6 * 3_600_000;
const MIN_SWEEP_MS = 60_000;

export interface RetentionSettings {
  ttlMs: number;
  keepLatest: number;
  everyMs: number;
}

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** `90d`, `36h`, `30m`, or plain milliseconds. Throws on anything else. */
export function parseDuration(name: string, raw: string): number {
  const m = /^(\d+)\s*(ms|s|m|h|d|w)?$/.exec(raw.trim());
  if (m === null) {
    throw new Error(
      `${name}=${JSON.stringify(raw)} is not a duration (use e.g. 90d, 36h, or milliseconds)`
    );
  }
  const n = Number(m[1]) * UNITS[m[2] ?? "ms"]!;
  if (!Number.isSafeInteger(n)) throw new Error(`${name}=${JSON.stringify(raw)} is out of range`);
  return n;
}

/**
 * The retention settings the environment asks for, or `undefined` when retention is OFF (no TTL, or
 * `off`). A value that is set but wrong THROWS: a typo must not leave a deployment silently
 * un-retained — or, worse, retained on a number nobody meant.
 */
export function parseRetentionSettings(
  env: Record<string, string | undefined> = process.env
): RetentionSettings | undefined {
  const raw = env.GENUI_RETENTION_TTL?.trim();
  if (raw === undefined || raw === "" || raw.toLowerCase() === "off") return undefined;
  const ttlMs = parseDuration("GENUI_RETENTION_TTL", raw);
  if (ttlMs < MIN_TTL_MS) {
    throw new Error(
      `GENUI_RETENTION_TTL=${raw} is under the 1h floor: a run is read by the request that awaits it for minutes after it ends, and a shorter TTL would race that read. Use "off" to disable retention.`
    );
  }
  const keepRaw = env.GENUI_RETENTION_SNAPSHOTS_KEEP?.trim();
  const keepLatest =
    keepRaw === undefined || keepRaw === "" ? DEFAULT_KEEP_LATEST : Number(keepRaw);
  if (!Number.isInteger(keepLatest) || keepLatest < 1) {
    throw new Error(
      `GENUI_RETENTION_SNAPSHOTS_KEEP=${keepRaw} must be an integer >= 1 (the latest snapshot is never pruned)`
    );
  }
  const everyRaw = env.GENUI_RETENTION_SWEEP_MS?.trim();
  const everyMs = everyRaw === undefined || everyRaw === "" ? DEFAULT_SWEEP_MS : Number(everyRaw);
  if (!Number.isSafeInteger(everyMs) || everyMs < 0 || (everyMs > 0 && everyMs < MIN_SWEEP_MS)) {
    throw new Error(
      `GENUI_RETENTION_SWEEP_MS=${everyRaw} must be 0 (boot only) or at least ${MIN_SWEEP_MS} ms`
    );
  }
  return { ttlMs, keepLatest, everyMs };
}

/** The validated, frozen loom policy for these settings. No `content` section: genUI uses no claim-check blobs in the log. */
export function genuiRetentionPolicy(
  s: Pick<RetentionSettings, "ttlMs" | "keepLatest">
): RetentionPolicy {
  return retentionPolicy({ terminalTtlMs: s.ttlMs, snapshots: { keepLatest: s.keepLatest } });
}

/**
 * The pin that keeps approval/promotion evidence: an execution genUI started as an approval gate, by
 * its id shape OR by the `app.approvals` row that names it (the row is the authority; the prefix is
 * the cheap check that needs no database and holds even if a row was lost).
 */
export function approvalEvidencePin(
  isApprovalExecution: (executionId: string) => Promise<boolean>
): PinPredicate {
  return async (executionId) =>
    executionId.startsWith(APPROVAL_EXECUTION_PREFIX) || (await isApprovalExecution(executionId));
}

/** OR of predicates, short-circuiting in order. */
export function anyPin(...pins: PinPredicate[]): PinPredicate {
  return async (executionId) => {
    for (const pin of pins) if (await pin(executionId)) return true;
    return false;
  };
}

// ── One pass ─────────────────────────────────────────────────────────────────────────────────────

export interface RetentionSummary {
  apply: boolean;
  /** Candidate executions examined. */
  scanned: number;
  /** Deleted (apply) / that would be deleted (dry run). */
  reclaimed: number;
  /** Past the TTL but held by a pin (audit evidence, a parked-on child). */
  pinned: number;
  /** Not terminal: parked or running, never a candidate for deletion. */
  notTerminal: number;
  /** Everything else loom reported (`kept`, `blocked-by-branch`, `unknown`, ...), by outcome. */
  other: Record<string, number>;
  /** Superseded snapshots deleted (apply) / that would be (dry run). */
  snapshotsPruned: number;
  /** Executions whose evaluation or deletion threw; left for the next pass. */
  failed: number;
}

export interface RetentionPassOptions {
  /** The app's own lifecycle (its pins and branch guard). */
  lifecycle: Pick<LogLifecycle, "evaluate" | "applyRetention" | "pruneSnapshots">;
  /** Executions worth examining (see `postgresRetentionCandidates`). */
  candidates: AsyncIterable<string>;
  policy: RetentionPolicy;
  /** The pins, consulted HERE as well as inside the lifecycle: the pass is safe over a pin-less lifecycle. */
  pin: PinPredicate;
  /** Default dry: report, delete nothing. */
  apply?: boolean;
  now?: number;
  /** Executions between two yields to the event loop (default 50). */
  batchSize?: number;
  pauseMs?: number;
  onError?: (executionId: string, err: unknown) => void;
}

const yieldFor = (ms: number): Promise<void> =>
  new Promise((resolve) => (ms > 0 ? setTimeout(resolve, ms) : setImmediate(resolve)));

/**
 * Classify every candidate with loom's own `evaluate` (so a preview cannot drift from the apply),
 * hold the pinned, delete the rest under `apply`, and prune superseded snapshots of the terminal
 * runs that stay. Serial, yielding every batch: it must never queue live traffic behind it.
 *
 * Snapshots are pruned only for `kept` / `blocked-by-branch` (terminal, unpinned). Never for a pinned
 * run (audit evidence stays whole) and never for a live one (its writer is still appending).
 */
export async function runRetentionPass(options: RetentionPassOptions): Promise<RetentionSummary> {
  const { lifecycle, policy, pin } = options;
  const apply = options.apply === true;
  const now = options.now ?? Date.now();
  const batchSize = options.batchSize ?? 50;
  const out: RetentionSummary = {
    apply,
    scanned: 0,
    reclaimed: 0,
    pinned: 0,
    notTerminal: 0,
    other: {},
    snapshotsPruned: 0,
    failed: 0,
  };
  let sinceYield = 0;
  for await (const executionId of options.candidates) {
    if (executionId === "" || isReservedStream(executionId)) continue;
    out.scanned++;
    try {
      const verdict = await lifecycle.evaluate(executionId, policy, now);
      if (verdict === "reclaimable" && (await pin(executionId))) {
        out.pinned++;
      } else if (verdict === "reclaimable") {
        if (apply) {
          const outcome = await lifecycle.applyRetention(executionId, policy, now);
          if (outcome === "reclaimed") out.reclaimed++;
          else count(out, outcome);
        } else {
          out.reclaimed++;
        }
      } else if (verdict === "pinned") {
        out.pinned++;
      } else if (verdict === "not-terminal") {
        out.notTerminal++;
      } else {
        count(out, verdict);
        if (
          policy.snapshots !== undefined &&
          (verdict === "kept" || verdict === "blocked-by-branch")
        ) {
          out.snapshotsPruned += await lifecycle.pruneSnapshots(executionId, {
            policy,
            dryRun: !apply,
          });
        }
      }
    } catch (err) {
      out.failed++;
      options.onError?.(executionId, err);
    }
    if (++sinceYield >= batchSize) {
      sinceYield = 0;
      await yieldFor(options.pauseMs ?? 0);
    }
  }
  return out;
}

function count(out: RetentionSummary, outcome: string): void {
  out.other[outcome] = (out.other[outcome] ?? 0) + 1;
}

export function describeSummary(s: RetentionSummary): string {
  const verb = s.apply ? "reclaimed" : "would reclaim";
  const other = Object.entries(s.other)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  return (
    `${s.scanned} examined, ${verb} ${s.reclaimed}, pinned ${s.pinned}, not terminal ${s.notTerminal}` +
    `${other === "" ? "" : `, ${other}`}, ${s.apply ? "snapshots pruned" : "snapshots would prune"} ${s.snapshotsPruned}` +
    `${s.failed > 0 ? `, ${s.failed} FAILED` : ""}`
  );
}

// ── The schedule ─────────────────────────────────────────────────────────────────────────────────

/** Runs `fn` iff this caller wins the cluster-wide lock; `{ ran: false }` means another replica holds it. */
export interface PassLock {
  tryRun<T>(fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
}

export interface RetentionSweeperOptions {
  run: () => Promise<RetentionSummary>;
  /** 0 = once, `initialDelayMs` after start. */
  everyMs: number;
  /** Delay before the first pass, so a boot's own load is not joined by a log scan (default 5 min). */
  initialDelayMs?: number;
  /** Clustered deployments pass the Postgres advisory lock; a single node needs none. */
  lock?: PassLock;
  log?: (message: string) => void;
}

export function startRetentionSweeper(options: RetentionSweeperOptions): { stop(): void } {
  const log = options.log ?? (() => {});
  let running = false;
  let stopped = false;
  const once = async (label: string): Promise<void> => {
    if (running || stopped) return;
    running = true;
    const startedAt = Date.now();
    try {
      const body = async (): Promise<void> => {
        const s = await options.run();
        log(`retention (${label}): ${describeSummary(s)} in ${Date.now() - startedAt}ms`);
      };
      if (options.lock === undefined) await body();
      else if (!(await options.lock.tryRun(body)).ran) {
        log(`retention (${label}) skipped: another replica is running it`);
      }
    } catch (err) {
      log(`retention (${label}) aborted: ${String(err).slice(0, 200)}`);
    } finally {
      running = false;
    }
  };
  let interval: ReturnType<typeof setInterval> | undefined;
  const delay = setTimeout(
    () => {
      void once("boot");
      if (options.everyMs > 0) {
        interval = setInterval(() => void once("periodic"), options.everyMs);
        interval.unref();
      }
    },
    options.initialDelayMs ?? 5 * 60_000
  );
  delay.unref();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(delay);
      if (interval !== undefined) clearInterval(interval);
    },
  };
}
