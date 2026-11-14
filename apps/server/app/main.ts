import * as net from "node:net";
import { migratePostgresStores } from "@loomwork/plugin-postgres";
import { Pool } from "pg";
import { startDomainMcpServer } from "./domain/mcpServer";
import { applyRevocation, initAuth } from "./http/auth";
import { domainMcpSecret } from "./http/auth";
import { startBus, stopBus } from "./http/bus";
import { applyRemoteSse, closeAllClients } from "./http/sse";
import { clusteredPolicy, singleNodeRule, startOrphanSweeper } from "./orphans";
import { parseRetentionSettings, startRetentionSweeper } from "./retention";
import { appRetentionPass } from "./retentionRun";
import { DOMAIN_DB_URL, LOOM_DB_URL, appDb, closePools, domainDb, loomDb } from "./store/db";
import { postgresSweepWatermark } from "./store/orphanWatermark";
import { postgresAdvisoryPassLock } from "./store/retentionStore";
import { cachedAllowedRegions } from "./store/users";
import { composeRegionResolver } from "./store/viewerScope";
import { MCP_HOST, MCP_PORT, SANDBOX_WORKERS, gemini, mcpClient } from "./wiring";

// Boot order matters:
//   1. migrate loom's store tables (events/snapshots/refs/timers/…)
//   2. sanity-check the app tables + domain seed (pnpm db:setup)
//   3. start the in-process MCP server over genui_domain
//   4. import the loom app (starts the TimerService → tool-watch schedule)
//   5. baseline the current toolset, start HTTP
/** ECONNREFUSED / DNS / connect-timeout — Postgres isn't reachable at all, as
 * opposed to reachable-but-unmigrated. Node wraps a multi-address connect
 * failure (IPv4 + IPv6) in an AggregateError, so unwrap it before matching. */
function isUnreachable(err: unknown): boolean {
  const codes = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EHOSTUNREACH", "ECONNRESET"]);
  const seen = new Set<unknown>();
  const walk = (e: unknown): boolean => {
    if (!e || typeof e !== "object" || seen.has(e)) return false;
    seen.add(e);
    const code = (e as { code?: string }).code;
    if (typeof code === "string" && codes.has(code)) return true;
    const nested = (e as { errors?: unknown }).errors;
    return Array.isArray(nested) && nested.some(walk);
  };
  return walk(err);
}

/**
 * Is `port` free? loom's MCP server has no error hook, so a port clash would
 * surface as an uncaught EADDRINUSE mid-boot. Checking first turns that into one
 * actionable line. (Inherently racy — this is a message, not a lock.)
 */
function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, () => probe.close(() => resolve(true)));
  });
}

/** Start the Slack bot when it is fully configured; otherwise stay off. */
async function startSlack(): Promise<{ stop: () => Promise<void> } | undefined> {
  const { SLACK_APP_TOKEN, SLACK_BOT_TOKEN, SLACK_PRINCIPAL, PUBLIC_ORIGIN } = await import(
    "./wiring"
  );
  if (SLACK_BOT_TOKEN === undefined || SLACK_APP_TOKEN === undefined) return undefined;
  if (SLACK_PRINCIPAL === undefined) {
    console.warn(
      "[genui] SLACK_BOT_TOKEN is set but GENUI_SLACK_PRINCIPAL is not — the bot would have no identity to build as; not starting it"
    );
    return undefined;
  }
  const { createSlackClient } = await import("./slack/client");
  const { createBot } = await import("./slack/bot");
  const { connectSocketMode } = await import("./slack/socket");
  const { canRenderText } = await import("./slack/image");

  // resvg silently drops text it has no font for, so a fontless container would
  // post charts with invisible labels. Decide once, loudly, at boot.
  const images = canRenderText();
  if (!images) {
    console.warn(
      "[genui] no usable font for chart rendering — the Slack bot will post its text rendering instead of images (install a font package, e.g. fonts-dejavu, to enable them)"
    );
  }

  const log = (message: string): void => console.log(`[slack] ${message}`);
  const client = createSlackClient(SLACK_BOT_TOKEN);
  const botUserId = await client.botUserId();
  const bot = createBot({
    client,
    principal: SLACK_PRINCIPAL,
    ...(PUBLIC_ORIGIN !== undefined && { publicOrigin: PUBLIC_ORIGIN }),
    images,
    log,
  });
  const connection = await connectSocketMode({
    client,
    appToken: SLACK_APP_TOKEN,
    onEvent: (event) => bot.handle(event, botUserId),
    log,
  });
  console.log(
    `[genui] Slack bot connected as ${botUserId}, building as ${SLACK_PRINCIPAL} (${images ? "image" : "text"} rendering)`
  );
  return connection;
}

/** Start the outbound MCP Apps server, unless GENUI_MCP_APPS_PORT=0 turns it off. */
async function startMcpAppsServer(): Promise<{ stop: () => Promise<void> } | undefined> {
  const { MCP_APPS_PORT, MCP_APPS_PRINCIPAL, MCP_APPS_TOKEN } = await import("./wiring");
  if (!MCP_APPS_PORT) return undefined;
  if (!(await portAvailable(MCP_APPS_PORT))) {
    console.error(
      `[genui] MCP Apps port ${MCP_APPS_PORT} is already in use — another genUI is running, or set GENUI_MCP_APPS_PORT (0 disables the MCP Apps server).`
    );
    process.exit(1);
  }
  const { createGenuiMcpServer } = await import("./mcp/server");
  const server = createGenuiMcpServer(MCP_APPS_PORT);
  await server.start();
  console.log(
    `[genui] MCP Apps server on ${server.url} (template pin ${server.pin}${
      MCP_APPS_TOKEN === undefined ? ", UNAUTHENTICATED — loopback only" : ""
    })`
  );
  if (MCP_APPS_PRINCIPAL === undefined) {
    console.warn(
      "[genui] GENUI_MCP_APPS_PRINCIPAL is unset — genui_list_dashboards / genui_generate_dashboard will refuse; opening a known token still works"
    );
  }
  return server;
}

async function main(): Promise<void> {
  // Taken before anything can start an execution: the single-node orphan rule
  // is "newest event predates this instant", so it must precede the config import.
  const bootAt = Date.now();
  // Parsed first so a mistyped GENUI_RETENTION_* refuses the boot before anything is migrated or served,
  // rather than leaving a deployment silently un-retained (or retained on a number nobody meant).
  const retentionSettings = parseRetentionSettings();
  try {
    // The pre-6.3 boot guard (6.3 F5): the legacy artifact model is gone from the code, so a
    // database that still holds its objects (an old backup restored, or an estate that never ran
    // the drop) is refused - loudly, BEFORE any schema migration, sweep or listener, so a refused
    // start mutates nothing. Any other failure (an unreachable database) falls to the catch below,
    // which refuses too: the guard fails CLOSED.
    {
      const { assertNoLegacyObjects, LegacyDatabaseRefused } = await import("./store/legacyGuard");
      try {
        await assertNoLegacyObjects(appDb);
      } catch (err) {
        if (!(err instanceof LegacyDatabaseRefused)) throw err;
        console.error(err.message);
        process.exit(1);
      }
    }

    const migrationPool = new Pool({ connectionString: LOOM_DB_URL, max: 1 });
    await migratePostgresStores(migrationPool);
    const { migrateAppTables } = await import("./store/migrate");
    await migrateAppTables(migrationPool);
    await migrationPool.end();

    // Durable content behind the tiered stores: reshape scripts (the sandbox resolves a
    // provider's scriptRef here) and sealed Experiences (checkpoint versions).
    const { attachDurableContent } = await import("./store/durableContent");
    attachDurableContent(appDb);
    // Retention: record the references of versions written before app.experience_refs existed.
    const { backfillExperienceRefs, sweepOrphanVersions } = await import("./store/experiences");
    const backfilled = await backfillExperienceRefs();
    if (backfilled > 0) console.log(`[genui] retention: recorded refs of ${backfilled} version(s)`);
    // Retention: versions of deleted dashboards that no checkpoint references (a crash or a lost
    // race between putting a version and committing its checkpoint) — at boot, then hourly.
    const sweep = async (): Promise<void> => {
      try {
        const gone = await sweepOrphanVersions();
        if (gone.length > 0) console.log(`[genui] retention: swept ${gone.length} orphan blob(s)`);
      } catch (err) {
        console.error("[genui] retention sweep failed:", err);
      }
    };
    await sweep();
    setInterval(() => void sweep(), 60 * 60 * 1000).unref();

    await appDb.query("SELECT 1 FROM app.users LIMIT 1");
    const { rows } = await domainDb.query("SELECT count(*)::int AS n FROM orders");
    console.log(
      `[genui] domain seed OK (${rows[0].n} orders in ${DOMAIN_DB_URL.split("@").pop()})`
    );
  } catch (err) {
    // AggregateError carries an empty .message; surface the nested code instead.
    const first = (err as { errors?: unknown[] })?.errors?.[0];
    const detail =
      (err instanceof Error && err.message) ||
      (first instanceof Error && first.message) ||
      String((err as { code?: string })?.code ?? err);
    if (isUnreachable(err)) {
      const target = LOOM_DB_URL.split("@").pop();
      console.error(
        `[genui] Postgres unreachable at ${target} (${detail}).\n        Start the local database: \`pnpm db:local:start\`\n        (or point DATABASE_URL_LOOM / DATABASE_URL_DOMAIN at a running instance).`
      );
    } else {
      console.error(
        `[genui] database not ready (${detail}).\n        Run \`pnpm db:setup\` first (creates the genui role, databases, tables, and seed).`
      );
    }
    process.exit(1);
  }

  // Compose the RBAC resolver so external published-page viewers (ext:… ids)
  // scope to their token's regions, while genUI users resolve from app.users.
  const mcp = await startDomainMcpServer(
    domainDb,
    composeRegionResolver(cachedAllowedRegions),
    MCP_PORT,
    { secret: domainMcpSecret(), host: MCP_HOST }
  );
  console.log(`[genui] MCP domain server on ${mcp.url}`);
  await mcpClient.connect();

  const { app, sandbox } = await import("./config");
  // Spawn the sandbox worker threads and compile QuickJS on each BEFORE serving.
  // Without this the first SANDBOX_WORKERS reshapes each pay a thread spawn plus
  // a ~25 ms WASM compile, on whichever request happened to be first.
  //
  // Not fatal, deliberately: only script-reshaped widgets go through the sandbox
  // (the built-in reshapers cover the common tools and never touch QuickJS), so a
  // pool that cannot start degrades some tiles rather than the service — and
  // refusing to boot over that would be the larger outage. But it is reported as
  // an ERROR carrying its own remedy, because the alternative failure mode is a
  // server that looks healthy while every scripted widget fails, and the lazy
  // warm on first use will not rescue it: if the worker entry does not resolve
  // (loom unbuilt, layout moved), it will not resolve later either.
  if (sandbox !== undefined) {
    const warmStart = Date.now();
    try {
      await sandbox.warm();
      console.log(
        `[genui] sandbox: ${SANDBOX_WORKERS === 0 ? "in-process" : `${SANDBOX_WORKERS} worker thread(s)`} ready in ${Date.now() - warmStart}ms`
      );
    } catch (err) {
      console.error(
        `[genui] sandbox worker pool FAILED to start — every script-reshaped widget will fail until this is fixed. Set GENUI_SANDBOX_WORKERS=0 to evaluate in-process instead. Cause: ${String(err)}`
      );
    }
  }
  const { baselineInitialTools } = await import("./domain/toolWatch");
  await baselineInitialTools();

  const { bindApp } = await import("./services/dashboards");
  bindApp(app);
  // The authoring service over loom-ui Experiences (slice 6.2): its operations run as a durable flow.
  const { bindAuthoringApp } = await import("./services/authoringBlueprints");
  bindAuthoringApp(app);
  const { bindRefineApp } = await import("./services/authoringRefine");
  bindRefineApp(app);
  const { bindGovernanceApp } = await import("./services/governance");
  bindGovernanceApp(app);
  const { bindIngestApp } = await import("./services/ingest");
  bindIngestApp(app);
  const { bindHydrateApp } = await import("./services/hydrate");
  bindHydrateApp(app);

  const { selfApprovalAllowed } = await import("./services/approvalPolicy");
  if (selfApprovalAllowed())
    console.warn(
      "[genui] GENUI_ALLOW_SELF_APPROVAL=1 — the two-person rule is OFF: an approval may name no approver (any signed-in user votes) and its creator may vote on it. Single-user/dev installs only."
    );

  // Cancel the parked approval gates of approvals a rehash superseded (evidence they bind no longer
  // exists under that hash); idempotent, a no-op on a clean database. The pre-6.3 boot guard
  // (assertNoLegacyObjects, above) is the single gate: a database that reaches here is post-6.3.
  const { retireSupersededApprovals } = await import("./services/governance");
  const retired = await retireSupersededApprovals(app.runtime, (m) => console.log(`[genui] ${m}`));
  if (retired.superseded > 0)
    console.log(
      `[genui] authoring: ${retired.superseded} superseded approval(s), ${retired.cancelled} parked execution(s) cancelled${retired.failed > 0 ? `, ${retired.failed} FAILED (retried next boot)` : ""}`
    );

  // Fold every stored user-registered component back into the owner-scoped
  // catalogue registry, so the composer can use them from the first request.
  const { loadUserComponentsIntoRegistry } = await import("./services/userComponents");
  const componentCount = await loadUserComponentsIntoRegistry();
  if (componentCount > 0) console.log(`[genui] loaded ${componentCount} user component(s)`);

  // Say which languages this deployment offers.
  //
  // Worth a line because the language picker HIDES itself when there is only one —
  // a dropdown with a single option is worse than no dropdown — so on a default
  // install the whole localization feature is invisible with nothing to explain it.
  // This is the one place someone would look.
  const { serverI18n } = await import("./i18n");
  const available = serverI18n.available();
  if (available.length > 1) {
    console.log(`[genui] locales: ${available.join(", ")}`);
  } else {
    console.log(
      "[genui] locales: en only — the language picker stays hidden until there is a second one.\n" +
        "        Add a locales/<tag>.json to offer one. To see the whole path working now,\n" +
        "        `pnpm i18n:pseudo` writes a generated en-XA catalogue you can select."
    );
  }

  // Load durable token revocations; when clustered, subscribe to the cross-
  // instance bus so SSE events, generation progress, and revocations reach the
  // replica holding each user's connection.
  await initAuth();
  const clustered = process.env.GENUI_CLUSTER === "1";
  if (clustered) {
    await startBus(LOOM_DB_URL, (env) => {
      if (env.t === "sse" || env.t === "sse-dashboard") applyRemoteSse(env);
      else applyRevocation(env.jti, env.exp);
    });
  }

  const { startHttpServer } = await import("./http/server");
  const server = startHttpServer({ mcp });

  // Retire the runs the previous process left `running` — see orphans.ts for why
  // this cancels rather than re-drives. After the listener is up, detached: the
  // scan folds every execution in the log, and a client should not wait on that.
  // The rules never touch a run this process started (single node: the newest
  // event predates bootAt; clustered: a live heartbeat lease vetoes, an expired one
  // condemns, no lease falls back to idle past the threshold), so running beside
  // live traffic is safe. GENUI_ORPHAN_SWEEP=0 is the kill switch.
  //
  // It must also not SLOW live traffic. It folds one execution at a time (one pool connection at
  // most), yields to the event loop every batch, and is incremental: only the executions touched
  // since the last complete sweep's watermark are folded, so a boot pays for what changed since
  // the previous process rather than for the whole log (a full pass over a 58k-execution log took
  // 42 s alone and 163 s beside an e2e suite).
  const sweeper =
    process.env.GENUI_ORPHAN_SWEEP === "0"
      ? undefined
      : startOrphanSweeper({
          runtime: app.runtime,
          source: app.stores.eventStore,
          ...(clustered
            ? clusteredPolicy(app.runtime, Number(process.env.GENUI_ORPHAN_STALE_MS ?? 15 * 60_000))
            : { rule: singleNodeRule(bootAt) }),
          // A replica that dies while others live is noticed by nobody's boot, so
          // clustered deployments sweep periodically; a single node cannot orphan
          // anything while it is up, so once at boot is complete.
          everyMs: clustered ? Number(process.env.GENUI_ORPHAN_SWEEP_MS ?? 10 * 60_000) : 0,
          watermark: postgresSweepWatermark({ app: appDb, loom: loomDb }),
          log: (message) => console.log(`[genui] ${message}`),
        });

  // Log retention: OFF unless GENUI_RETENTION_TTL is set (see retention.ts for what it may delete and
  // what is pinned). A first pass shortly after boot, then every GENUI_RETENTION_SWEEP_MS. The pass
  // always runs under a Postgres advisory lock, so exactly one process (a replica, or the operator's
  // `loom:retention --apply`) works at a time and the others skip; a replica that dies releases it with its connection. The settings were parsed (and a bad
  // value refused) before the listener came up.
  const retentionSweeper =
    retentionSettings === undefined
      ? undefined
      : startRetentionSweeper({
          run: appRetentionPass(app.lifecycle, retentionSettings, {
            apply: true,
            scheduled: true,
            log: (message) => console.error(`[genui] ${message}`),
          }),
          everyMs: retentionSettings.everyMs,
          // ALWAYS locked, single node included: `pnpm loom:retention -- --apply` takes the same lock, so
          // the operator's pass can never overlap the server's (duplicate lifecycle facts, doubled cost).
          lock: postgresAdvisoryPassLock(appDb),
          log: (message) => console.log(`[genui] ${message}`),
        });

  // genUI as an MCP Apps server: any MCP host (Claude among them) can open a
  // published dashboard and render it inline from the pinned ui:// template.
  const mcpApps = await startMcpAppsServer();

  // genUI in a chat: a Slack message becomes a dashboard, a threaded reply
  // refines it. Off unless both Slack tokens are configured.
  const slack = await startSlack().catch((err) => {
    console.error(`[genui] Slack bot failed to start: ${String(err)}`);
    return undefined;
  });

  const { offlineForced } = await import("./wiring");
  console.log(
    `[genui] LLM: ${
      offlineForced
        ? "OFFLINE fallback (no key or GENUI_LLM_OFFLINE=1) — deterministic default dashboards"
        : `live Gemini (${gemini.modelName}) with offline fallback on quota/outage`
    }`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return; // idempotent — a second SIGTERM won't re-enter
    shuttingDown = true;
    console.log(`[genui] shutting down (${signal})`);
    // Drain SSE first so server.close() isn't blocked forever by keep-alive
    // streams, then stop accepting connections and let in-flight requests finish.
    closeAllClients();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 10_000).unref(); // hard cap on the drain
    });
    sweeper?.stop();
    retentionSweeper?.stop();
    await Promise.allSettled([
      stopBus(),
      // The pool holds live threads; a terminated worker mid-reshape only costs
      // a dashboard tile that was already going to be dropped by the drain above.
      sandbox?.close(),
      mcp.close(),
      mcpApps?.stop(),
      slack?.stop(),
      mcpClient.disconnect(),
      closePools(),
    ]);
    console.log("[genui] shutdown complete");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // A stray rejection or throw must not silently drop every SSE client / leave
  // the process wedged. Log; on a truly uncaught exception, shut down cleanly.
  process.on("unhandledRejection", (reason) => {
    console.error("[genui] unhandledRejection:", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[genui] uncaughtException:", err);
    void shutdown("uncaughtException");
  });
}

void main().catch((err) => {
  console.error("[genui] boot failed:", err);
  process.exit(1);
});
