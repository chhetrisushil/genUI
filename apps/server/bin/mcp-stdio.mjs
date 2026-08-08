#!/usr/bin/env node
// ── stdio ↔ HTTP bridge for the genUI MCP Apps server ────────────────────────
//
// Claude Desktop (and every other host that launches a local MCP server) speaks
// newline-delimited JSON-RPC over stdio; loom's `createMcpServer` speaks JSON-RPC
// over HTTP POST. This is the adapter between the two — transport only, no
// policy: it never invents a result, and every response it emits came from the
// server.
//
// Two conformance details it owns, both properties of the FRAMING rather than of
// any tool:
//
//   • A notification (no `id`) must produce no reply on stdout. The HTTP server
//     answers every POST with a body; the bridge drops the body when the request
//     it answered had no id.
//   • `initialize` negotiates a protocol version. The server announces a fixed
//     one; a host that asked for an older version it does support would treat the
//     mismatch as a failed handshake, so the bridge echoes back the version the
//     client asked for when the server's reply is merely different (the served
//     capabilities — notably the io.modelcontextprotocol/ui extension — are
//     passed through untouched).
//
// Usage (claude_desktop_config.json):
//   "genui": {
//     "command": "node",
//     "args": ["/abs/path/to/genUI/apps/server/bin/mcp-stdio.mjs"],
//     "env": { "GENUI_MCP_APPS_URL": "http://localhost:8789", "GENUI_MCP_APPS_TOKEN": "…" }
//   }

import * as path from "node:path";
import { createInterface } from "node:readline";

// Fall back to the repo-root .env (values already in the environment win), so a
// host config that names the command but forgets the token still authenticates
// against the server it is pointed at.
try {
  process.loadEnvFile(path.resolve(import.meta.dirname, "../../../.env"));
} catch {
  // no .env — rely on the ambient environment
}

const URL_BASE = process.env.GENUI_MCP_APPS_URL ?? "http://localhost:8789";
const TOKEN = process.env.GENUI_MCP_APPS_TOKEN;
const TIMEOUT_MS = Number(process.env.GENUI_MCP_APPS_TIMEOUT_MS ?? 120_000);
const DEBUG = process.env.GENUI_MCP_APPS_DEBUG === "1";

/** MCP protocol versions this bridge is willing to echo back to a client. */
const KNOWN_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
  "2026-01-26",
]);

let clientProtocolVersion;

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function logErr(message) {
  // stderr only — anything on stdout must be JSON-RPC. A host that launches this
  // bridge captures stderr (Claude Desktop: ~/Library/Logs/Claude/mcp-server-*.log),
  // which is the only window into what the host actually sent.
  process.stderr.write(`[genui-mcp-stdio] ${message}\n`);
}

/**
 * Trace the wire. A host's own log records that a message happened, not what was
 * in it — and every MCP Apps failure so far has hinged on a field nobody could
 * see (did the host declare the ui extension? did it ever call the tool?). One
 * compact line per message by default; GENUI_MCP_APPS_DEBUG=1 for full bodies.
 */
function trace(direction, message) {
  const arrow = direction === "in" ? "→" : "←";
  if (DEBUG) {
    const body = JSON.stringify(message);
    logErr(`${arrow} ${body.length > 4000 ? `${body.slice(0, 4000)}…[${body.length}B]` : body}`);
    return;
  }
  const id = message?.id !== undefined ? ` id=${message.id}` : "";
  if (message?.method !== undefined) {
    const tool = message.params?.name !== undefined ? ` ${message.params.name}` : "";
    logErr(`${arrow} ${message.method}${tool}${id}`);
    return;
  }
  const kind = message?.error !== undefined ? `error ${message.error.message}` : "result";
  logErr(`${arrow} ${kind}${id} (${JSON.stringify(message ?? null).length}B)`);
}

/** Does the host say it can render MCP Apps? The answer decides everything. */
function reportUiSupport(params) {
  const ui = params?.capabilities?.extensions?.["io.modelcontextprotocol/ui"];
  logErr(
    ui === undefined
      ? "host did NOT declare the io.modelcontextprotocol/ui extension — it will not render the dashboard, no matter what the server sends"
      : `host declares MCP Apps: ${JSON.stringify(ui)}`
  );
}

async function forward(message) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(URL_BASE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
      },
      body: JSON.stringify(message),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function negotiate(response) {
  if (clientProtocolVersion === undefined) return response;
  const served = response?.result?.protocolVersion;
  if (typeof served !== "string" || served === clientProtocolVersion) return response;
  if (!KNOWN_VERSIONS.has(clientProtocolVersion)) return response;
  logErr(`echoing client protocolVersion ${clientProtocolVersion} (server offered ${served})`);
  return { ...response, result: { ...response.result, protocolVersion: clientProtocolVersion } };
}

async function handle(message) {
  const isRequest =
    message !== null &&
    typeof message === "object" &&
    message.id !== undefined &&
    message.id !== null;
  trace("in", message);
  if (message?.method === "initialize") {
    if (typeof message.params?.protocolVersion === "string") {
      clientProtocolVersion = message.params.protocolVersion;
    }
    reportUiSupport(message.params);
  }

  try {
    const response = await forward(message);
    // A notification's reply is not a message on the wire — drop it.
    if (!isRequest) return;
    trace("out", response);
    write(message.method === "initialize" ? negotiate(response) : response);
  } catch (err) {
    const reason =
      err?.name === "AbortError" ? `timed out after ${TIMEOUT_MS}ms` : String(err?.message ?? err);
    logErr(`${message?.method ?? "request"} failed: ${reason}`);
    if (!isRequest) return;
    write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32603, message: `genUI MCP server unreachable at ${URL_BASE}: ${reason}` },
    });
  }
}

const rl = createInterface({ input: process.stdin });
// Serialise: hosts may pipeline requests, and out-of-order replies to a stdio
// client are legal but needlessly hard to debug. Dashboards are cheap to read.
let queue = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    logErr(`ignoring non-JSON line (${trimmed.length} bytes)`);
    return;
  }
  const batch = Array.isArray(message) ? message : [message];
  for (const item of batch) queue = queue.then(() => handle(item));
});
// stdin closing means the host is done sending, NOT that in-flight work can be
// dropped: a request already forwarded still owes the host a reply on stdout.
rl.on("close", () => {
  void queue.then(() => process.exit(0));
});
