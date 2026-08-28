import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { GenerationOutcome } from "../app/compose/outcome";
import { appDb } from "../app/store/db";
import {
  generationBaseline,
  listGenerationOutcomes,
  recordGenerationOutcome,
} from "../app/store/generationOutcomes";
import { migrateLoomDb } from "./db";

// The generation-quality baseline against the real schema. Worth an integration
// test rather than a mocked one because everything that can go wrong here is in
// the SQL: the window arithmetic that splits current from previous, the text[]
// round-trip for failure kinds, and the promise that recording never throws.

// Every row this file writes carries an `itest-` model, and cleanup keys on
// THAT rather than on the id. An id-keyed cleanup missed the row written by the
// error-path test, which then sat in the table polluting every later window —
// and because it was a valid row, nothing ever complained.
const MODEL = "itest-main";

const outcome = (over: Partial<GenerationOutcome> = {}): GenerationOutcome => ({
  result: "clean",
  attempts: 1,
  parseRetries: 0,
  widgetsPlanned: 6,
  widgetsKept: 6,
  failureKinds: [],
  ...over,
});

let pool: Pool;
let n = 0;
/** Record an outcome and hand back the id it was written under, so a test that
 * needs to reach back for that exact row never has to infer which one it was. */
async function record(o: GenerationOutcome, model = MODEL): Promise<string> {
  const id = `gen-itest-${(n += 1)}`;
  await recordGenerationOutcome({ id, userId: "alice", model, outcome: o });
  return id;
}

beforeAll(async () => {
  pool = await migrateLoomDb();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await appDb.query("DELETE FROM app.generation_outcomes WHERE model LIKE 'itest-%'");
});

describe("generation outcome store", () => {
  it("round-trips an outcome, failure kinds included", async () => {
    await record(
      outcome({
        result: "partial",
        attempts: 2,
        parseRetries: 1,
        widgetsKept: 4,
        failureKinds: ["unknownTool", "wrongShapeForWidget"],
      })
    );
    const [row] = await listGenerationOutcomes({ sinceDays: 1, model: MODEL });
    expect(row).toMatchObject({
      result: "partial",
      attempts: 2,
      parseRetries: 1,
      widgetsPlanned: 6,
      widgetsKept: 4,
      failureKinds: ["unknownTool", "wrongShapeForWidget"],
      userId: "alice",
      dashboardId: null,
    });
  });

  // A failed generation never created a dashboard, and that is exactly the row a
  // baseline must not lose — so there is deliberately no FK on dashboard_id.
  it("records a generation that produced no dashboard", async () => {
    await record(outcome({ result: "failed", widgetsKept: 0, failureKinds: ["toolCallFailed"] }));
    const [row] = await listGenerationOutcomes({ sinceDays: 1, model: MODEL });
    expect(row.dashboardId).toBeNull();
    expect(row.result).toBe("failed");
  });

  // A baseline is only meaningful within one model: comparing this week against
  // a different model measures the swap, not a regression.
  it("scopes a window to one model", async () => {
    await record(outcome(), "itest-a");
    await record(outcome({ result: "failed", widgetsKept: 0 }), "itest-b");

    const a = await generationBaseline({ days: 1, model: "itest-a" });
    expect(a.current.total).toBe(1);
    expect(a.current.rates.clean).toBe(1);

    const b = await generationBaseline({ days: 1, model: "itest-b" });
    expect(b.current.rates.failed).toBe(1);
  });

  it("splits the window from the one before it", async () => {
    await record(outcome());
    const older = await record(outcome({ result: "partial", widgetsKept: 3 }));
    // Backdate that exact row into the previous window.
    const moved = await appDb.query(
      `UPDATE app.generation_outcomes SET created_at = now() - interval '5 days'
        WHERE id = $1`,
      [older]
    );
    expect(moved.rowCount, "the row to backdate was written").toBe(1);

    const base = await generationBaseline({ days: 3, model: MODEL });
    expect(base.current.total).toBe(1);
    expect(base.current.rates.clean).toBe(1);
    expect(base.previous?.total).toBe(1);
    expect(base.previous?.rates.partial).toBe(1);
  });

  // Zeroed previous-window stats would read as a catastrophic regression rather
  // than as "we have not been running long enough to say".
  it("reports no previous window as null, not as zeroes", async () => {
    await record(outcome());
    const base = await generationBaseline({ days: 3, model: MODEL });
    expect(base.previous).toBeNull();
  });

  // The canned offline plan validates perfectly, so every degraded row is
  // "clean". Counting them makes generation quality look its very best at the
  // exact moment the model is unavailable — which is why they are excluded.
  it("keeps degraded generations out of the baseline", async () => {
    await record(outcome());
    await recordGenerationOutcome({
      id: "gen-itest-degraded",
      userId: "alice",
      model: MODEL,
      degraded: true,
      outcome: outcome(),
    });

    const listed = await listGenerationOutcomes({ sinceDays: 1, model: MODEL });
    expect(listed.map((r) => r.id)).not.toContain("gen-itest-degraded");

    const base = await generationBaseline({ days: 1, model: MODEL });
    expect(base.current.total, "only the live generation counts").toBe(1);
    expect(base.degradedExcluded).toBe(1);
  });

  it("can still produce the degraded rows when asked for them", async () => {
    await recordGenerationOutcome({
      id: "gen-itest-degraded-2",
      userId: "alice",
      model: MODEL,
      degraded: true,
      outcome: outcome(),
    });
    const all = await listGenerationOutcomes({
      sinceDays: 1,
      model: MODEL,
      includeDegraded: true,
    });
    expect(all.map((r) => r.id)).toContain("gen-itest-degraded-2");
    expect(all[0].degraded).toBe(true);
  });

  // Telemetry must never cost a user their dashboard, and this is called on the
  // failure path too — where throwing would replace a useful error with a
  // database one.
  it("never throws when the write fails", async () => {
    await expect(
      recordGenerationOutcome({
        id: "x".repeat(5000),
        userId: "nobody-with-this-id",
        model: MODEL,
        outcome: outcome(),
      })
    ).resolves.toBeUndefined();
  });

  it("is idempotent on the execution id, so a retried write cannot double-count", async () => {
    const entry = { id: "gen-itest-dup", userId: "alice", model: MODEL, outcome: outcome() };
    await recordGenerationOutcome(entry);
    await recordGenerationOutcome({ ...entry, outcome: outcome({ result: "failed" }) });
    const rows = await listGenerationOutcomes({ sinceDays: 1, model: MODEL });
    expect(rows.filter((r) => r.id === "gen-itest-dup")).toHaveLength(1);
  });
});
