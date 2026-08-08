#!/usr/bin/env node
// ── A minimal MCP Apps HOST, for developing the dashboard template ───────────
//
// loom is deliberately not an MCP Apps host (ADR 0072 D2) and neither is genUI:
// iframe sandboxing and CSP synthesis belong to the client application. But the
// template is code that only ever runs inside somebody else's iframe, and
// "open Claude and squint" is a poor development loop. So this is a throwaway
// host — just enough of the protocol to render one dashboard the way a real host
// would, and no more:
//
//   • fetches ui://genui/dashboard-host over resources/read and mounts it in a
//     sandboxed iframe (allow-scripts only — no same-origin, like the real thing)
//   • answers ui/initialize with a host context, then delivers the tool result
//     as ui/notifications/tool-result
//   • proxies the View's tools/call back to the MCP server, which is what makes
//     the refresh button real
//
// Not a security boundary and not a product surface: development only.
//
//   node apps/server/bin/mcp-app-preview.mjs [token]
//   → http://localhost:8790

import * as http from "node:http";
import * as path from "node:path";

// Read the same repo-root .env the server reads (values already in the
// environment win). Without this the bearer token has to be re-exported by hand
// for a tool whose whole point is a fast loop.
try {
  process.loadEnvFile(path.resolve(import.meta.dirname, "../../../.env"));
} catch {
  // no .env — rely on the ambient environment
}

const MCP_URL = process.env.GENUI_MCP_APPS_URL ?? "http://localhost:8789";
const MCP_TOKEN = process.env.GENUI_MCP_APPS_TOKEN;
const PORT = Number(process.env.GENUI_MCP_PREVIEW_PORT ?? 8790);
const ARG = process.argv[2];

// The two tokens in play look alike and mean opposite things. Passing the bearer
// token where the dashboard token belongs is the obvious slip, so name it.
const MISTAKEN_BEARER = ARG !== undefined && ARG === MCP_TOKEN;
if (MISTAKEN_BEARER) {
  console.error(
    "The argument is the DASHBOARD's public token (from genui_list_dashboards), not GENUI_MCP_APPS_TOKEN — that one is read from the environment. Ignoring it; paste a dashboard token in the page."
  );
}
const TOKEN = MISTAKEN_BEARER ? undefined : ARG;

let seq = 0;
async function rpc(method, params) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(MCP_TOKEN ? { authorization: `Bearer ${MCP_TOKEN}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
  if (res.status === 401) {
    throw new Error(
      MCP_TOKEN === undefined
        ? `${MCP_URL} requires a bearer token and none was found — set GENUI_MCP_APPS_TOKEN (it lives in the repo-root .env).`
        : `${MCP_URL} rejected the bearer token — GENUI_MCP_APPS_TOKEN does not match the running server's.`
    );
  }
  if (!res.ok) throw new Error(`MCP server said HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

function page(templateHtml, token) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>MCP Apps preview — genUI</title>
<style>
  body { margin:0; font:13px system-ui, sans-serif; background:#0d1117; color:#e6edf3; }
  header { padding:10px 14px; border-bottom:1px solid #30363d; display:flex; gap:12px; align-items:center; }
  input { flex:1; font:inherit; padding:5px 8px; background:#0d1117; color:inherit; border:1px solid #30363d; border-radius:6px; }
  button { font:inherit; padding:5px 12px; background:#238636; color:#fff; border:0; border-radius:6px; cursor:pointer; }
  #log { padding:6px 14px; color:#8b949e; font:11px ui-monospace, monospace; white-space:pre-wrap; max-height:120px; overflow:auto; }
  iframe { display:block; width:100%; border:0; background:#0d1117; }
</style></head><body>
<header>
  <strong>MCP Apps host (dev)</strong>
  <input id="token" value="${token ?? ""}" placeholder="dashboard public token" />
  <button id="open" type="button">Open</button>
</header>
<div id="log"></div>
<iframe id="view" sandbox="allow-scripts" srcdoc="${templateHtml.replace(/"/g, "&quot;")}"></iframe>
<script>
  var view = document.getElementById("view");
  var log = document.getElementById("log");
  var tokenInput = document.getElementById("token");
  function note(line) { log.textContent += line + "\\n"; log.scrollTop = log.scrollHeight; }

  function toView(msg) { view.contentWindow.postMessage(msg, "*"); }

  async function call(name, args) {
    const res = await fetch("/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "tools/call", params: { name: name, arguments: args } })
    });
    return await res.json();
  }

  async function open() {
    const token = tokenInput.value.trim();
    if (!token) return;
    note("tools/call genui_open_dashboard " + token);
    const result = await call("genui_open_dashboard", { token: token });
    if (result.isError) { note("ERROR: " + (result.content && result.content[0] && result.content[0].text)); return; }
    note("→ " + (result.content[0].text.split("\\n")[0]));
    toView({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result });
  }
  document.getElementById("open").addEventListener("click", open);

  window.addEventListener("message", async function (event) {
    var msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;

    if (msg.method === "ui/initialize") {
      toView({ jsonrpc: "2.0", id: msg.id, result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: { serverTools: {} },
        hostInfo: { name: "genui-preview-host", version: "1" },
        hostContext: { theme: "dark", displayMode: "inline", containerDimensions: { width: 900, maxHeight: 900 } }
      }});
      note("ui/initialize ← handshake");
      if (tokenInput.value.trim()) open();
      return;
    }
    if (msg.method === "ui/notifications/size-changed") {
      view.style.height = Math.max(200, msg.params.height) + "px";
      return;
    }
    if (msg.method === "tools/call") {
      note("view → tools/call " + msg.params.name);
      var result = await call(msg.params.name, msg.params.arguments);
      toView({ jsonrpc: "2.0", id: msg.id, result: result });
      return;
    }
  });
</script></body></html>`;
}

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      if (req.method === "POST" && req.url === "/rpc") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { method, params } = JSON.parse(Buffer.concat(chunks).toString());
        const result = await rpc(method, params);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      const resource = await rpc("resources/read", { uri: "ui://genui/dashboard-host" });
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(page(resource.contents[0].text, TOKEN));
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" }).end(String(err?.message ?? err));
    }
  })();
});

server.listen(PORT, () => {
  console.log(`MCP Apps preview host on http://localhost:${PORT} (server ${MCP_URL})`);
});
