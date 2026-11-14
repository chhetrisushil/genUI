import type { EffectContext } from "@loomwork/effect-runtime";
import type { KillScope, KillSwitchRegistry, KillVerdict } from "@loomwork/middleware";
import { appDb } from "./store/db";

// ── The operator kill switch ─────────────────────────────────────────────────
// loom's `killSwitchMiddleware` asks a `KillSwitchRegistry` before EVERY effect (outermost, so a
// stopped effect never resolves a secret, spends budget or calls the model) and refuses with a typed,
// non-retryable `KillSwitchEngagedError`. loom ships an in-memory registry; genUI does not use it.
//
// WHY POSTGRES AND NOT `InMemoryKillSwitch`. genUI runs as a fleet under GENUI_CLUSTER=1. An
// in-memory flag lives in ONE process: an operator who stops a runaway agent through the admin
// endpoint would stop whichever replica the load balancer happened to pick, while the others keep
// calling the model. A stop that only works on one node is worse than none, because the operator
// believes it worked. So the flags live in `app.kill_switch` (migrate.ts), every replica reads them,
// and the registry declares `scope: "shared"` — which is also what loom's out-of-process tooling
// (`loom resume`) requires before it will trust a registry to carry a stop.
//
// WHY AN ADMIN ENDPOINT AND NOT AN ENV VAR. An env var needs a redeploy or a restart, which is the
// exact latency a kill switch exists to avoid, and a restart would also drop the in-flight work the
// operator is trying to inspect. The endpoint (http/routes.ts, `/api/admin/kill-switch`) sits beside
// the other admin routes and inherits their `GENUI_ADMIN_USERS` check.
//
// WHAT A STOP DOES AND DOES NOT DO (loom's own contract): it refuses the NEXT effect. An effect
// already in flight finishes, and an execution is not cancelled — a stopped run fails at its next
// effect. `system` stops EVERY effect, including the dashboard data reads (mcp.invoke) that serve a
// published page; for an LLM runaway prefer `workflow`.
//
// COST. `check` runs before every effect and must never wait on the database. It serves an in-memory
// snapshot and, once the snapshot is older than `ttlMs`, starts a BACKGROUND refresh (single flight)
// without awaiting it. A stop therefore reaches other replicas within about `ttlMs` plus one query,
// and immediately on the replica that received it. The refresh query has its own SHORT timeout
// (`queryTimeoutMs`, default 1.5 s) instead of the pool's 5 s connect / 15 s statement limits, so a
// hung database costs the next refresh a short wait in the background, not the caller.
//
// FAILURE. Only the very first read (nothing cached yet) and a snapshot older than `staleMaxMs`
// (default 30 s: the registry has been unreadable that long) make `check` wait for / surface a read.
// If that read fails `check` throws, which loom treats as a refusal (fail closed): a switch that
// errors open is off exactly when the store it reads is down. The refusal reads "registry
// unavailable" (refusal.ts), distinct from an administrator's stop. The event store lives in the
// same database, so effects would be failing anyway. Inside `staleMaxMs` the last snapshot is used.

/**
 * The scopes the admin API accepts. loom also has `tenant`, but genUI never sets a principal
 * `tenant`, so a tenant stop would be accepted, listed, and never match anything: refused instead.
 */
export const KILL_SCOPES: readonly KillScope[] = ["system", "workflow"];

export interface KillFlag {
  scope: KillScope;
  key: string;
  reason: string;
  setBy: string;
  setAt: string;
}

/** The slice of a pg pool this uses, so tests can inject a fake instead of a database. */
export interface KillSwitchDb {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface KillSwitchOptions {
  /** How long a snapshot is trusted before the next effect re-reads it. Default 2000. */
  ttlMs?: number;
  /** How long a failed refresh may keep serving the last snapshot before failing closed. Default 30000. */
  staleMaxMs?: number;
  /** Timeout of the refresh query, ms. Default 1500. */
  queryTimeoutMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

const toFlag = (row: Record<string, unknown>): KillFlag => ({
  scope: row.scope as KillScope,
  key: String(row.key ?? ""),
  reason: String(row.reason ?? ""),
  setBy: String(row.set_by ?? ""),
  setAt: new Date(row.set_at as string | Date).toISOString(),
});

export class PgKillSwitch implements KillSwitchRegistry {
  /** The flags live in a store every replica reads, so a stop issued on any one applies to all. */
  readonly scope = "shared" as const;

  private flags: KillFlag[] = [];
  private loadedAt = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<void> | undefined;
  private readonly ttlMs: number;
  private readonly staleMaxMs: number;
  private readonly queryTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly db: KillSwitchDb,
    options: KillSwitchOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? 2_000;
    this.staleMaxMs = options.staleMaxMs ?? 30_000;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 1_500;
    this.now = options.now ?? Date.now;
  }

  async check(ctx: EffectContext): Promise<KillVerdict | undefined> {
    const age = this.now() - this.loadedAt;
    if (age >= this.staleMaxMs) {
      // Never loaded, or unreadable for too long: wait for a read, and fail closed if it fails.
      await this.refresh();
    } else if (age >= this.ttlMs) {
      // Serve the snapshot; refresh behind it. Errors are the next check's problem (it ages out).
      void this.refresh().catch(() => undefined);
    }
    const tenant = ctx.principal?.tenant;
    // Broadest first, like InMemoryKillSwitch: a system stop wins over a narrower one.
    const system = this.flags.find((f) => f.scope === "system");
    if (system !== undefined) return { scope: "system", reason: system.reason };
    if (tenant !== undefined) {
      const f = this.flags.find((x) => x.scope === "tenant" && x.key === tenant);
      if (f !== undefined) return { scope: "tenant", key: tenant, reason: f.reason };
    }
    const wf = this.flags.find((x) => x.scope === "workflow" && x.key === ctx.workflowId);
    if (wf !== undefined) return { scope: "workflow", key: ctx.workflowId, reason: wf.reason };
    return undefined;
  }

  /** Re-read the flags now (single flight). Rejects when the table cannot be read within the timeout. */
  refresh(): Promise<void> {
    this.refreshing ??= this.load().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** Refresh strictly AFTER a write (a read already in flight may predate it). Never fails the caller. */
  private async reload(): Promise<void> {
    try {
      await this.refreshing?.catch(() => undefined);
      await this.refresh();
    } catch (err) {
      // The write committed; the flag is in the table and every replica (this one included) picks it up
      // on its next refresh. Reporting the stop as failed would make an operator retry a done thing.
      console.error(`[genui] kill switch: written, but the reload failed (${String(err)})`);
    }
  }

  private async load(): Promise<void> {
    this.flags = await this.read();
    this.loadedAt = this.now();
  }

  private async read(): Promise<KillFlag[]> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `kill-switch registry unavailable: read timed out after ${this.queryTimeoutMs}ms`
            )
          ),
        this.queryTimeoutMs
      );
    });
    try {
      const { rows } = await Promise.race([
        this.db.query(
          "SELECT scope, key, reason, set_by, set_at FROM app.kill_switch ORDER BY set_at"
        ),
        timeout,
      ]);
      return rows.map(toFlag);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Engage a stop. Idempotent: stopping what is stopped replaces its reason. Takes effect here at once. */
  async stop(scope: KillScope, key: string, reason: string, setBy: string): Promise<KillFlag> {
    const { rows } = await this.db.query(
      `INSERT INTO app.kill_switch (scope, key, reason, set_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (scope, key) DO UPDATE SET reason = EXCLUDED.reason, set_by = EXCLUDED.set_by, set_at = now()
       RETURNING scope, key, reason, set_by, set_at`,
      [scope, scope === "system" ? "" : key, reason, setBy]
    );
    const flag = toFlag(rows[0] as Record<string, unknown>);
    // Apply the committed write to the local snapshot NOW: "takes effect here at once" must not hinge on
    // the follow-up read succeeding. The reload below then only reconciles with other writers.
    this.flags = [
      ...this.flags.filter((f) => !(f.scope === flag.scope && f.key === flag.key)),
      flag,
    ];
    await this.reload();
    return flag;
  }

  /** Lift a stop. Returns whether one was engaged. */
  async resume(scope: KillScope, key: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      "DELETE FROM app.kill_switch WHERE scope = $1 AND key = $2",
      [scope, scope === "system" ? "" : key]
    );
    const k = scope === "system" ? "" : key;
    this.flags = this.flags.filter((f) => !(f.scope === scope && f.key === k));
    await this.reload();
    return (rowCount ?? 0) > 0;
  }

  /** What is stopped right now, read from the table (not the cache), for the operator. */
  status(): Promise<KillFlag[]> {
    return this.read();
  }
}

/** GENUI_KILLSWITCH_TTL_MS, validated: a NaN here would make `check` never refresh, i.e. a dead switch. */
function ttlFromEnv(): number {
  const raw = process.env.GENUI_KILLSWITCH_TTL_MS;
  if (raw === undefined || raw.trim() === "") return 2_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`GENUI_KILLSWITCH_TTL_MS must be a number >= 0 (got "${raw}").`);
  }
  return n;
}

export const killSwitch = new PgKillSwitch(appDb, { ttlMs: ttlFromEnv() });
