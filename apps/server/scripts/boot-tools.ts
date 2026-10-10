// ── Making --hydrate self-sufficient ─────────────────────────────────────────
//
// A table's column headers and a chart's series labels exist only in hydrated
// data, so collecting them means calling the domain tools. Those tools are
// served by an MCP server that `app/main.ts` starts — which is why --hydrate
// used to require a separate `pnpm dev`, announce that it had hydrated
// everything, and collect nothing when you forgot.
//
// Requiring a second terminal to run an extraction is a bad trade. These scripts
// already open the real database; opening the tool server too is the same kind
// of thing, and it removes the failure mode entirely rather than reporting it
// more clearly.
//
// An already-running server is used as-is. Starting a second one on the same
// port would fail, and a developer with `pnpm dev` up is the common case.

export interface ToolSession {
  /** True when the tools are reachable — hydration is worth attempting. */
  ready: boolean;
  /** Whether this process started the server, and so must stop it. */
  owned: boolean;
  close(): Promise<void>;
}

/** Are the tools already answering? */
async function toolsAnswer(): Promise<boolean> {
  try {
    const { listToolInfo } = await import("../app/wiring");
    return (await listToolInfo()).length > 0;
  } catch {
    return false;
  }
}

/**
 * Make the domain tools reachable, starting the server if nobody else has.
 *
 * Returns a session whose `close()` is safe to call unconditionally: it stops
 * only what this process started, so a `pnpm dev` you had running survives.
 */
export async function openToolSession(): Promise<ToolSession> {
  const { mcpClient } = await import("../app/wiring");
  // Checkpoints are sealed Experiences whose bytes (and reshape scripts) live in Postgres, as
  // the server attaches them at boot: without this a script reading or hydrating a checkpoint
  // sees an empty memory tier and every Experience checkpoint is "refused (artifact-missing)".
  const { attachDurableContent } = await import("../app/store/durableContent");
  attachDurableContent();

  // Someone else's server (a dev process, usually). Connect and use it.
  try {
    await mcpClient.connect();
    if (await toolsAnswer()) {
      return { ready: true, owned: false, close: async () => mcpClient.disconnect() };
    }
  } catch {
    // Nothing listening yet — start our own below.
  }

  try {
    const { startDomainMcpServer } = await import("../app/domain/mcpServer");
    const { domainDb } = await import("../app/store/db");
    const { cachedAllowedRegions } = await import("../app/store/users");
    const { composeRegionResolver } = await import("../app/store/viewerScope");
    const { MCP_HOST, MCP_PORT } = await import("../app/wiring");
    const { domainMcpSecret } = await import("../app/http/auth");

    const mcp = await startDomainMcpServer(
      domainDb,
      composeRegionResolver(cachedAllowedRegions),
      MCP_PORT,
      { secret: domainMcpSecret(), host: MCP_HOST }
    );
    await mcpClient.connect();

    // Hydration runs through the services layer, which needs the loom app bound
    // before it can invoke anything.
    const { app } = await import("../app/config");
    const { bindApp } = await import("../app/services/dashboards");
    bindApp(app);

    if (!(await toolsAnswer())) {
      await mcp.close();
      return { ready: false, owned: false, close: async () => {} };
    }
    return {
      ready: true,
      owned: true,
      close: async () => {
        await mcpClient.disconnect().catch(() => {});
        await mcp.close().catch(() => {});
      },
    };
  } catch (err) {
    console.warn(
      `  ! could not start the domain tool server: ${err instanceof Error ? err.message : String(err)}`
    );
    return { ready: false, owned: false, close: async () => {} };
  }
}
