import { isReservedStream } from "@loomwork/event-runtime";
import {
  type PinPredicate,
  type RetentionPolicy,
  retentionPolicy,
} from "@loomwork/workflow-runtime";
import type { LogLifecycle } from "@loomwork/workflow-runtime";
import { APPROVAL_EXECUTION_PREFIX } from "./human/approvalGrant";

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
//     suspended on it is read by the supervisor to resume the parent. Since loom ca14242a the default
//     `awaitedByParent` pin keeps an orchestration child while its RECORDED parent is live (durable,
//     so the operator script is covered too); config.ts also registers the supervisor with
//     `app.supervise` (loom's in-process `pinParkedChildren`). genUI's approval pin is OR-ed with both.
//  3. A parked run is never terminal, so retention never considers it (`not-terminal`).
//
// The loom CLI's `retention run` builds its OWN LogLifecycle from the stores, WITHOUT this app's pins
// (it cannot know them). Do not run it against a genUI database: it would delete approval evidence.
// `pnpm loom:retention` runs this module's pass over the app's own lifecycle instead.

/** The execution id `services/governance.ts` gives an approval gate: `approval-<approvalId>`. */
// The prefix is owned by the approval grant (human/approvalGrant.ts), which also seals these gates.
export { APPROVAL_EXECUTION_PREFIX } from "./human/approvalGrant";

/** A terminal run is read by the request that awaited it for at most a few minutes (settle: 5 min). */
export const MIN_TTL_MS = 3_600_000;
/**
 * Deletions per pass unless `GENUI_RETENTION_MAX_PER_PASS` says otherwise. A HARD cap that bounds one
 * pass's duration and lock hold. (It was first added to contain loom's `emitLifecycleFact` reading the
 * whole `__loom_lifecycle__` stream per deletion; loom 5bb5b133 sequences from the stream tip, so each
 * deletion now costs the same.) See docs/operations.md "Log retention".
 */
export const DEFAULT_MAX_PER_PASS = 500;
/** Executions one scheduled pass may examine (it resumes from a persisted cursor next time). */
export const DEFAULT_SCAN_BUDGET = 5_000;
/** How often the sweep re-runs unless `GENUI_RETENTION_SWEEP_MS` says otherwise. */
export const DEFAULT_SWEEP_MS = 6 * 3_600_000;
const MIN_SWEEP_MS = 60_000;

export interface RetentionSettings {
  ttlMs: number;
  /** Hard cap on deletions in one pass (the pass stops and the next one continues). */
  maxPerPass: number;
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
  const maxRaw = env.GENUI_RETENTION_MAX_PER_PASS?.trim();
  const maxPerPass = maxRaw === undefined || maxRaw === "" ? DEFAULT_MAX_PER_PASS : Number(maxRaw);
  if (!Number.isSafeInteger(maxPerPass) || maxPerPass < 1) {
    throw new Error(`GENUI_RETENTION_MAX_PER_PASS=${maxRaw} must be an integer >= 1`);
  }
  const everyRaw = env.GENUI_RETENTION_SWEEP_MS?.trim();
  const everyMs = everyRaw === undefined || everyRaw === "" ? DEFAULT_SWEEP_MS : Number(everyRaw);
  if (!Number.isSafeInteger(everyMs) || everyMs < 0 || (everyMs > 0 && everyMs < MIN_SWEEP_MS)) {
    throw new Error(
      `GENUI_RETENTION_SWEEP_MS=${everyRaw} must be 0 (boot only) or at least ${MIN_SWEEP_MS} ms`
    );
  }
  return { ttlMs, maxPerPass, everyMs };
}

/**
 * The validated, frozen loom policy for this TTL. No `snapshots` or `content` section: snapshots are
 * deleted WITH their execution, and genUI keeps no claim-check blobs in the log (operations.md).
 */
export function genuiRetentionPolicy(s: Pick<RetentionSettings, "ttlMs">): RetentionPolicy {
  return retentionPolicy({ terminalTtlMs: s.ttlMs });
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
  /** Executions whose evaluation or deletion threw; left for the next pass. */
  failed: number;
  /** The deletion cap stopped the pass: more is reclaimable and the next pass continues. */
  capped: boolean;
  /** The last candidate fully handled (the resume point when `capped`). */
  lastId: string | undefined;
}

export interface RetentionPassOptions {
  /** The app's own lifecycle (its pins and branch guard). */
  lifecycle: Pick<LogLifecycle, "evaluate" | "applyRetention">;
  /** Executions worth examining, ascending (see `scanCandidates`). */
  candidates: AsyncIterable<string>;
  policy: RetentionPolicy;
  /** The pins, consulted HERE as well as inside the lifecycle: the pass is safe over a pin-less lifecycle. */
  pin: PinPredicate;
  /** Default dry: report, delete nothing. */
  apply?: boolean;
  /** HARD cap on deletions (dry runs count what they would delete against it). Default {@link DEFAULT_MAX_PER_PASS}. */
  maxReclaim?: number;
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
 * hold the pinned, and delete the rest under `apply` until the cap. Serial, yielding every batch: it
 * must never queue live traffic behind it.
 *
 * Snapshots are not pruned separately: loom deletes an execution's snapshots with it, and genUI saves
 * them only when a run suspends, so a surviving run has a handful. A prune pass over the runs that stay
 * would cost a log read per run per cycle for nothing; it was removed rather than left unreachable.
 */
export async function runRetentionPass(options: RetentionPassOptions): Promise<RetentionSummary> {
  const { lifecycle, policy, pin } = options;
  const apply = options.apply === true;
  const now = options.now ?? Date.now();
  const batchSize = options.batchSize ?? 50;
  const maxReclaim = options.maxReclaim ?? DEFAULT_MAX_PER_PASS;
  if (!Number.isSafeInteger(maxReclaim) || maxReclaim < 1) {
    throw new RangeError(`maxReclaim must be an integer >= 1 (got ${maxReclaim})`);
  }
  const out: RetentionSummary = {
    apply,
    scanned: 0,
    reclaimed: 0,
    pinned: 0,
    notTerminal: 0,
    other: {},
    failed: 0,
    capped: false,
    lastId: undefined,
  };
  let sinceYield = 0;
  for await (const executionId of options.candidates) {
    if (executionId === "" || isReservedStream(executionId)) continue;
    try {
      const verdict = await lifecycle.evaluate(executionId, policy, now);
      if (verdict === "reclaimable" && (await pin(executionId))) {
        out.pinned++;
      } else if (verdict === "reclaimable") {
        if (out.reclaimed >= maxReclaim) {
          out.capped = true; // stop BEFORE this one: it is the next pass's first
          break;
        }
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
      }
    } catch (err) {
      out.failed++;
      options.onError?.(executionId, err);
    }
    out.scanned++;
    out.lastId = executionId;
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
    `${other === "" ? "" : `, ${other}`}` +
    `${s.capped ? ", STOPPED AT THE DELETION CAP (the next pass continues)" : ""}` +
    `${s.failed > 0 ? `, ${s.failed} FAILED` : ""}`
  );
}

// ── Finding candidates without reading the whole log ─────────────────────────────────────────────
//
// loom's Postgres schema has no executions table, no status column and no index on time: the only
// index is (execution_id, sequence). So the walk is a KEYSET over execution ids, a page at a time
// (each query reads at most `pageSize` ids and their tip events through that index, so none can run
// into statement_timeout), and a pass keeps a CURSOR: it examines at most `maxScanned` executions,
// saves where it stopped and resumes there, wrapping to the start at the end of the log. A pinned
// approval or a gate parked for good is therefore re-judged once per cycle over the log, not once per
// pass. Cost of a full cycle is one index tip read per execution plus a fold of each idle one.

export interface ScanPage {
  /** The ids of this page whose newest event is older than the cutoff, ascending. */
  idle: string[];
  /** How many ids the page covered (idle or not). */
  covered: number;
  /** The last id covered, to resume after. */
  last: string | undefined;
  /** No ids remain after `last`. */
  done: boolean;
}
export type ScanFn = (
  cutoffMs: number,
  after: string | undefined,
  limit: number
) => Promise<ScanPage>;

/** A scan page whose id query succeeded but whose idle lookup failed: carries where the page ended, so a stuck walk can skip it. */
export class ScanPageError extends Error {
  constructor(
    readonly last: string,
    cause: unknown
  ) {
    super(`scan page ending at ${JSON.stringify(last)} failed: ${String(cause).slice(0, 200)}`);
    this.name = "ScanPageError";
  }
}

/** Consecutive aborts at one cursor before the walk skips the page that keeps failing. */
export const MAX_STUCK_ABORTS = 3;

/**
 * Detects a walk wedged on one page (e.g. a statement timeout on a pathological execution). After
 * {@link MAX_STUCK_ABORTS} consecutive failures at the same cursor it names where to skip to - only for
 * a {@link ScanPageError}, which knows where its page ended. Skipping delays judgment of that page's
 * executions to the next cycle; it never deletes anything, `evaluate` still decides each one.
 */
export class StuckWalkGuard {
  private at: string | undefined;
  private n = 0;
  failed(cursor: string | undefined, err: unknown): { skipTo: string } | undefined {
    if (this.n > 0 && this.at === cursor) this.n++;
    else {
      this.at = cursor;
      this.n = 1;
    }
    if (this.n >= MAX_STUCK_ABORTS && err instanceof ScanPageError) {
      this.n = 0;
      return { skipTo: err.last };
    }
    return undefined;
  }
  succeeded(): void {
    this.n = 0;
  }
}

export interface CandidateStream {
  ids: AsyncIterable<string>;
  /** Where the walk stood: `position` after the last page read; `exhausted` once it ran off the end. */
  state: { position: string | undefined; exhausted: boolean; covered: number };
}

export function scanCandidates(options: {
  scan: ScanFn;
  cutoffMs: number;
  /** Resume after this id (default: from the start). */
  after?: string;
  pageSize?: number;
  /** Stop after covering this many ids (default: no limit). */
  maxScanned?: number;
}): CandidateStream {
  const pageSize = options.pageSize ?? 250;
  const budget = options.maxScanned ?? Number.POSITIVE_INFINITY;
  const state = { position: options.after, exhausted: false, covered: 0 };
  async function* ids(): AsyncGenerator<string> {
    while (state.covered < budget) {
      const limit = Math.max(1, Math.min(pageSize, budget - state.covered));
      const page = await options.scan(options.cutoffMs, state.position, limit);
      state.covered += page.covered;
      for (const id of page.idle) yield id;
      if (page.last !== undefined) state.position = page.last;
      if (page.done) {
        state.exhausted = true;
        return;
      }
    }
  }
  return { ids: ids(), state };
}

/** Where the next scheduled pass resumes: after the last handled id if the cap stopped this one, else the walk's own position; the start again after the end. */
export function nextCursor(
  summary: RetentionSummary,
  stream: CandidateStream,
  startedAfter: string | undefined
): string | undefined {
  if (summary.capped) return summary.lastId ?? startedAfter;
  return stream.state.exhausted ? undefined : stream.state.position;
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
  /** REQUIRED, single node included: the operator's `--apply` takes the same lock. */
  lock: PassLock;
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
      if (!(await options.lock.tryRun(body)).ran) {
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
