#!/usr/bin/env node
// ── See what the bot would post, without a Slack workspace ───────────────────
//
// Renders a published dashboard into Block Kit and prints a Block Kit Builder
// URL — Slack's own renderer, so what you see is what a channel gets. The point
// is a fast loop on the message design (bar widths, table columns, sparkline
// density) that does not require creating an app, granting scopes, and inviting
// a bot to a channel first.
//
//   node apps/server/bin/slack-preview.mjs <dashboard-public-token>
//
// Reads GENUI_MCP_APPS_URL / GENUI_MCP_APPS_TOKEN from the repo-root .env, the
// same as the other dev tools here.

import { spawnSync } from "node:child_process";
import * as path from "node:path";

const here = import.meta.dirname;
const repoRoot = path.resolve(here, "../../..");

try {
  process.loadEnvFile(path.join(repoRoot, ".env"));
} catch {
  // no .env — rely on the ambient environment
}

const token = process.argv[2];
if (token === undefined) {
  console.error("usage: node apps/server/bin/slack-preview.mjs <dashboard-public-token>");
  console.error("  (get one from genui_list_dashboards, or the studio's publish dialog)");
  process.exit(2);
}

// The renderer is TypeScript in the server app; run it through the same tsx the
// server uses rather than maintaining a compiled copy for one dev script.
const script = `
import { dashboardMessage } from "./app/slack/blocks";
async function main() {
const url = process.env.GENUI_MCP_APPS_URL ?? "http://localhost:8789";
const auth = process.env.GENUI_MCP_APPS_TOKEN;
const res = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", ...(auth ? { authorization: "Bearer " + auth } : {}) },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "genui_open_dashboard", arguments: { token: ${JSON.stringify(token)} } },
  }),
});
if (!res.ok) { console.error("genUI MCP server said HTTP " + res.status + " (is the server running?)"); process.exit(1); }
const body = await res.json();
if (body.error || body.result?.isError) {
  console.error(body.error?.message ?? body.result.content[0].text);
  process.exit(1);
}
const message = dashboardMessage(body.result.structuredContent, {
  subtitle: "Built in 12s — reply in this thread to change it",
  publicUrl: (process.env.GENUI_PUBLIC_ORIGIN ?? "http://localhost:8787") + "/p/" + ${JSON.stringify(token)},
});
console.log(JSON.stringify(message.blocks, null, 2));
console.error("\\nPaste into Slack's renderer:\\nhttps://app.slack.com/block-kit-builder/#" +
  encodeURIComponent(JSON.stringify({ blocks: message.blocks })));
}
void main();
`;

const serverDir = path.join(repoRoot, "apps/server");
const result = spawnSync(path.join(serverDir, "node_modules/.bin/tsx"), ["--eval", script], {
  cwd: serverDir,
  stdio: "inherit",
  env: process.env,
});
process.exit(result.status ?? 1);
