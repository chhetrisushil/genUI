import type { Pool, PoolClient } from "pg";

/**
 * Run `fn` on one connection inside `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`: every query
 * sees ONE snapshot (a status that composes several verifies cannot mix two moments), and Postgres
 * itself refuses a write (`cannot execute INSERT in a read-only transaction`), so "read-only" is
 * enforced, not promised. Always rolled back.
 */
export async function inSnapshot<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return await fn(c);
  } finally {
    try {
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  }
}
