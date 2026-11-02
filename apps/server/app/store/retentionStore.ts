import { type PassLock, type ScanFn, ScanPageError } from "../retention";

// ── The Postgres side of retention ───────────────────────────────────────────────────────────────
//
// The scan reads loom's `events` table directly, like orphanWatermark.ts's `touchedSince` (the
// EventStore SPI lists ids but cannot say "idle since"), and both are covered against the real schema
// by test/retention.itest.ts so a loom schema change fails a test, not a sweep. The lock is
// what keeps two passes (replicas, or the operator script beside the server) from overlapping.

interface Queryable {
  query<R extends Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[] }>;
}

/**
 * One keyset page of the log: up to `limit` execution ids after `after` (code point order, the same
 * `DISTINCT ... COLLATE "C"` query loom's `listExecutionsPage` runs over idx_events_exec), and which of
 * them are idle - their newest event (an index tip read each) older than the cutoff. Bounded by `limit`
 * on both statements, so it cannot reach statement_timeout however large the log is.
 *
 * The idle test is a necessary condition for eligibility, never a sufficient one: retention ages a run
 * from its terminal event, which is never later than its newest event, so a run excluded here (a late
 * outcome was appended after the end) is merely collected on a later pass.
 */
export function postgresRetentionScan(loom: Queryable): ScanFn {
  return async (cutoffMs, after, limit) => {
    const { rows } =
      after === undefined
        ? await loom.query<{ id: string }>(
            'SELECT DISTINCT execution_id COLLATE "C" AS id FROM events ORDER BY 1 LIMIT $1',
            [limit + 1]
          )
        : await loom.query<{ id: string }>(
            'SELECT DISTINCT execution_id COLLATE "C" AS id FROM events WHERE execution_id COLLATE "C" > $1 ORDER BY 1 LIMIT $2',
            [after, limit + 1]
          );
    const ids = rows.slice(0, limit).map((r) => r.id);
    if (ids.length === 0) return { idle: [], covered: 0, last: undefined, done: true };
    const idle = await loom
      .query<{ id: string }>(
        `SELECT i.id AS id
         FROM unnest($1::text[]) AS i(id)
         CROSS JOIN LATERAL (
           SELECT e."timestamp" AS ts FROM events e
            WHERE e.execution_id = i.id ORDER BY e.sequence DESC LIMIT 1
         ) t
        WHERE t.ts < $2
        ORDER BY i.id COLLATE "C"`,
        [ids, Math.floor(cutoffMs)]
      )
      .catch((err) => {
        throw new ScanPageError(ids[ids.length - 1]!, err);
      });
    return {
      idle: idle.rows.map((r) => r.id),
      covered: ids.length,
      last: ids[ids.length - 1],
      done: rows.length <= limit,
    };
  };
}

/** Where the scheduled pass resumes (app.retention_cursor): one row, one process-independent cursor. */
export interface CursorStore {
  load(): Promise<string | undefined>;
  /** `undefined` clears it (the next pass starts at the beginning of the log). */
  save(cursor: string | undefined): Promise<void>;
}

export function postgresRetentionCursor(app: Queryable, name = "retention"): CursorStore {
  return {
    async load() {
      const { rows } = await app.query<{ cursor: string | null }>(
        "SELECT cursor FROM app.retention_cursor WHERE name = $1",
        [name]
      );
      return rows[0]?.cursor ?? undefined;
    },
    async save(cursor) {
      await app.query(
        `INSERT INTO app.retention_cursor (name, cursor) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`,
        [name, cursor ?? null]
      );
    },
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
