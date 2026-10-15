#!/usr/bin/env node
import { GenUIClient } from "@genui/client";
import { render } from "ink";
import { App } from "./app.js";
import { locale } from "./i18n.js";
import { MOUSE_DISABLE, MOUSE_ENABLE } from "./mouse.js";

// A fully interactive terminal UI for GenUI, over the SAME headless SDK the web
// studio and the read-only terminal renderer use — only the render target (Ink)
// and the input layer are new. Usage:
//   genui-tui [dashboardId] [--user <id>] [--base <url>]
// Live SSE push needs a global EventSource (run under --experimental-eventsource,
// as the "dev"/"start" scripts do); without it the client degrades to poll-on-key.

interface CliArgs {
  dashboardId: string | null;
  /** null when no --user/GENUI_USER was given → show the interactive picker. */
  userId: string | null;
  baseUrl: string;
}

function parseArgs(argv: string[]): CliArgs {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") continue; // standard end-of-flags separator (e.g. via `pnpm … --`)
    if (a.startsWith("--")) flags.set(a.slice(2), argv[++i] ?? "");
    else positional.push(a);
  }
  return {
    dashboardId: positional[0] ?? flags.get("dashboard") ?? process.env.GENUI_DASHBOARD ?? null,
    // No default user — seeds are alice/bob, and picking one is the RBAC demo lever.
    userId: flags.get("user") ?? process.env.GENUI_USER ?? null,
    // Default to the server's actual port (8787), not renderer-terminal's stale :3000.
    baseUrl: flags.get("base") ?? process.env.GENUI_BASE_URL ?? "http://localhost:8787",
  };
}

// Alternate screen buffer: take over a clean full screen (like vim/less/htop) and
// restore the user's terminal + scrollback verbatim on exit. Only when stdout is a
// real TTY, so piped/redirected runs are untouched.
const ALT_ENTER = "\x1b[?1049h\x1b[2J\x1b[H";
const ALT_LEAVE = "\x1b[?1049l";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";

async function main(): Promise<void> {
  const { dashboardId, userId, baseUrl } = parseArgs(process.argv.slice(2));
  const client = new GenUIClient(baseUrl);
  // Dashboard CONTENT is translated server-side, so the terminal has to ask for the
  // same locale its chrome is rendering in (GENUI_LOCALE, else the shell's LC_*).
  client.locale = locale;

  // Fast path: a valid --user logs in straight away; anything else (no flag, or a
  // bad/unknown id) falls through to the interactive user picker instead of
  // crashing with "invalid credentials".
  let user: import("@genui/shared").UserInfo | null = null;
  // Password mode has no password-free fast path: the sign-in screen asks for it (masked).
  const passwordMode = await client
    .authMode()
    .then((r) => r.authMode === "password")
    .catch(() => false);
  if (userId && !passwordMode) {
    try {
      user = (await client.login(userId)).user;
    } catch {
      // The picker will surface the choice visually; the alt screen clears this.
    }
  }

  const useAlt = process.stdout.isTTY === true;
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    if (useAlt) process.stdout.write(MOUSE_DISABLE + CURSOR_SHOW + ALT_LEAVE);
  };
  // Belt-and-braces: restore the terminal however the process ends.
  process.on("exit", restore);

  if (useAlt) process.stdout.write(ALT_ENTER + CURSOR_HIDE + MOUSE_ENABLE);
  const { waitUntilExit } = render(
    <App client={client} user={user} initialDashboardId={dashboardId} />,
    { exitOnCtrlC: false } // we handle quit ourselves for clean SSE teardown
  );
  try {
    await waitUntilExit();
  } finally {
    client.closeEvents();
    restore();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`genui-tui: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
