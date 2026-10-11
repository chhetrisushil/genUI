#!/usr/bin/env node
import { GenUIClient, HydrationController } from "@genui/ui-sdk";
import { TerminalRenderer } from "./TerminalRenderer.js";
import { t } from "./i18n.js";

// A live terminal surface for a GenUI dashboard. Reuses the headless SDK exactly
// as the web client does — the only difference is the render target. Usage:
//   genui-terminal <dashboardId> [--user <id>] [--base <url>]
// or via env: GENUI_BASE_URL, GENUI_USER, GENUI_DASHBOARD.

interface CliArgs {
  dashboardId: string;
  userId: string;
  baseUrl: string;
}

function parseArgs(argv: string[]): CliArgs {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      flags.set(a.slice(2), argv[++i] ?? "");
    } else {
      positional.push(a);
    }
  }
  const dashboardId = positional[0] ?? flags.get("dashboard") ?? process.env.GENUI_DASHBOARD ?? "";
  const userId = flags.get("user") ?? process.env.GENUI_USER ?? "demo";
  const baseUrl = flags.get("base") ?? process.env.GENUI_BASE_URL ?? "http://localhost:3000";
  return { dashboardId, userId, baseUrl };
}

async function main(): Promise<void> {
  const { dashboardId, userId, baseUrl } = parseArgs(process.argv.slice(2));
  if (!dashboardId) {
    process.stderr.write(
      `${t("usage: genui-terminal <dashboardId> [--user <id>] [--base <url>]")}\n`
    );
    process.exit(2);
  }

  const client = new GenUIClient(baseUrl);
  await client.login(userId);
  const detail = await client.getDashboard(dashboardId);

  if (detail.layout === undefined) {
    process.stderr.write(`${t("this dashboard's layout is only served to its editors")}\n`);
    process.exit(1);
  }
  const hydration = new HydrationController((req) => client.hydrate(req), dashboardId);
  const renderer = new TerminalRenderer({
    layout: detail.layout,
    hydration,
    write: (chunk) => process.stdout.write(chunk),
    clear: () => process.stdout.write("\x1b[2J\x1b[H"),
  });

  // Re-hydrate everything when the server signals a change — each widget's block
  // still updates independently (slice-scoped), so unaffected widgets don't flash.
  client.onEvent(() => hydration.invalidateAll());

  const shutdown = (): void => {
    renderer.stop();
    client.closeEvents();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  renderer.start();

  // Keep the process alive as a persistent live view. Without an SSE stream (no
  // EventSource in this host) nothing else holds the event loop open once the
  // initial hydration settles, so the dashboard stays on screen until Ctrl-C.
  process.stdin.resume();
}

main().catch((err: unknown) => {
  process.stderr.write(`genui-terminal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
