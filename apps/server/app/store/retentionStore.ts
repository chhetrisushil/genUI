import type { PassLock } from "../retention";

// ── The Postgres side of retention ───────────────────────────────────────────────────────────────
//
// Two statements read loom's `events` table directly, like orphanWatermark.ts's `touchedSince` (the
// EventStore SPI lists ids but cannot say "idle since"), and both are covered against the real schema
// by test/retention.itest.ts so a loom schema change fails a test, not a sweep. The third is the one
// lock a clustered deployment needs.

interface Queryable {
  query<R extends Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[] }>;
}

/**
 * Ids of executions whose NEWEST event is older than `cutoffMs`. A necessary condition for
 * eligibility, never a sufficient one: retention ages a run from its terminal event, which is never
 * later than its newest event, so a run excluded here (a late outcome was appended after the end)
 * is merely collected on a later pass. It makes a pass cost the old runs, not the whole log.
 */
export function postgresRetentionCandidates(
  loom: Queryable
): (cutoffMs: number) => AsyncIterable<string> {
  return async function* (cutoffMs) {
    const { rows } = await loom.query<{ id: string }>(
      `SELECT execution_id COLLATE "C" AS id FROM events
        GROUP BY execution_id HAVING MAX("timestamp") < $1 ORDER BY 1`,
      [Math.floor(cutoffMs)]
    );
    for (const r of rows) yield r.id;
  };
}

/** Whether `app.approvals` names this execution: the approval gate's run, the audit record's home. */
export function postgresApprovalOwnsExecution(
  app: Queryable
): (executionId: string) => Promise<boolean> {
  return async (executionId) => {
    const { rows } = await app.query(
      "SELECT 1 FROM app.approvals WHERE execution_id = $1 LIMIT 1",
      [executionId]
    );
    return rows.length > 0;
  };
}

interface Connectable {
  connect(): Promise<
    Queryable & {
      release(destroy?: boolean | Error): void;
    }
  >;
}

/** 'genU' - the advisory-lock namespace; `RETENTION_LOCK_KEY` picks this pass inside it. */
const LOCK_NAMESPACE = 0x67656e55;
const RETENTION_LOCK_KEY = 1;

/**
 * A SESSION advisory lock on a dedicated connection, held for the whole pass. A replica that dies
 * releases it with its connection; a replica that cannot take it skips the pass (another is running
 * it). It guards against two replicas archiving/deleting the same execution at once, which loom
 * tolerates but does not coordinate.
 */
export function postgresAdvisoryPassLock(pool: Connectable): PassLock {
  return {
    async tryRun(fn) {
      const client = await pool.connect();
      let destroy = false;
      try {
        const { rows } = await client.query<{ ok: boolean }>(
          "SELECT pg_try_advisory_lock($1, $2) AS ok",
          [LOCK_NAMESPACE, RETENTION_LOCK_KEY]
        );
        if (rows[0]?.ok !== true) return { ran: false };
        try {
          return { ran: true, value: await fn() };
        } finally {
          // If the unlock fails the lock is still held: destroy the connection, which releases it.
          await client
            .query("SELECT pg_advisory_unlock($1, $2)", [LOCK_NAMESPACE, RETENTION_LOCK_KEY])
            .catch(() => {
              destroy = true;
            });
        }
      } catch (err) {
        destroy = true;
        throw err;
      } finally {
        client.release(destroy);
      }
    },
  };
}
