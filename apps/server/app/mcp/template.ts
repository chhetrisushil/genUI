import { MCP_UI_MIME_TYPE, hashResourceBody } from "@loomwork/plugin-mcp";

// ── The ONE genUI dashboard-host template (MCP Apps / SEP-1865 egress) ───────
//
// MCP Apps ships CODE: an HTML resource a host renders in a sandboxed iframe.
// genUI never generates that markup per dashboard. This module exports a SINGLE
// static template whose only job is to render a declarative payload — the public
// widget list plus its canonical data, delivered as `structuredContent` — and to
// re-read it through an ambient tool. loom's ADR 0072 discipline, applied to the
// genUI widget vocabulary instead of the A2UI catalog:
//
//   • No per-dashboard code, so the template is a fixed, reviewable, content-
//     pinned build artifact — what the extension's pre-declaration security
//     model assumes (hosts prefetch and review templates up front).
//   • The rendered UI is a pure function of (pinned template hash, payload).
//   • `structuredContent` carries DATA only. Provider specs — tool names,
//     arguments, execution graphs — never cross the boundary (vision §7.1/§9),
//     exactly as for the login-free public page.
//
// Why not loom's `@loomwork/plugin-mcp-app` surface host: that template renders the
// A2UI catalog (Text/Badge/Row/Column/List/Button) folded from SURFACE_PATCH
// events — the right projection for an agent surface, and the wrong one for a
// dashboard, which is charts, tables and metrics over CanonicalDataShape. This
// is the same binding at the same seam with genUI's vocabulary; the server half
// (createMcpServer, `_meta.ui`, audience + journaled/ambient boundaries) is
// loom's, unchanged.
//
// The template is deliberately dependency-free and CSP-safe: no external fetch,
// no inline handlers, no eval, no innerHTML for payload values. Charts are
// hand-built SVG. A host's default `default-src 'none'` policy is enough.

/** The URI the dashboard-host template is published under. */
export const DASHBOARD_HOST_URI = "ui://genui/dashboard-host";

/** MIME type the MCP Apps extension requires for HTML apps. */
export const DASHBOARD_HOST_MIME_TYPE = MCP_UI_MIME_TYPE;

/** The ambient, app-visible tool the View re-reads its payload through. */
export const DASHBOARD_DATA_TOOL = "genui_dashboard_data";

export const DASHBOARD_HOST_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>genUI dashboard</title>
<style>
  :root {
    --bg: #ffffff; --panel: #ffffff; --border: rgba(15,23,42,.12);
    --text: #0f172a; --dim: #64748b; --accent: #2563eb; --grid: rgba(15,23,42,.08);
    --ok: #16a34a; --warn: #d97706; --crit: #dc2626;
    --s1: #2563eb; --s2: #0891b2; --s3: #7c3aed; --s4: #d97706; --s5: #db2777;
  }
  [data-theme="dark"] {
    --bg: #0d1117; --panel: #161b22; --border: rgba(240,246,252,.12);
    --text: #e6edf3; --dim: #8b949e; --accent: #58a6ff; --grid: rgba(240,246,252,.08);
    --ok: #4ade80; --warn: #fbbf24; --crit: #f87171;
    --s1: #58a6ff; --s2: #22d3ee; --s3: #a78bfa; --s4: #fbbf24; --s5: #f472b6;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: transparent; }
  body {
    font: 13px/1.5 var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
    color: var(--text);
  }
  #app { padding: 12px; }
  .head { display: flex; align-items: baseline; gap: 10px; margin: 0 0 10px; flex-wrap: wrap; }
  .title { font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
  .meta { font-size: 11px; color: var(--dim); }
  .spacer { flex: 1 1 auto; }
  .btn {
    font: inherit; font-size: 11px; padding: 4px 10px; cursor: pointer;
    color: var(--text); background: transparent;
    border: 1px solid var(--border); border-radius: 6px;
  }
  .btn:hover { border-color: var(--accent); color: var(--accent); }
  .btn[disabled] { opacity: .5; cursor: default; }
  .grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 10px; }
  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px 12px; min-width: 0; overflow: hidden;
    display: flex; flex-direction: column; gap: 6px;
  }
  .card-title { font-size: 11px; font-weight: 600; color: var(--dim); text-transform: uppercase; letter-spacing: .04em; }
  .body { min-width: 0; flex: 1 1 auto; }
  .empty { color: var(--dim); font-size: 12px; font-style: italic; }
  .metric-value { font-size: 30px; font-weight: 650; letter-spacing: -0.02em; line-height: 1.15; }
  .metric-unit { font-size: 12px; color: var(--dim); margin-left: 5px; }
  .metric-label { font-size: 11px; color: var(--dim); margin-top: 2px; }
  .delta { display: inline-block; margin-left: 8px; font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 999px; vertical-align: middle; }
  .delta.up { color: var(--ok); background: color-mix(in srgb, var(--ok) 14%, transparent); }
  .delta.down { color: var(--crit); background: color-mix(in srgb, var(--crit) 14%, transparent); }
  .legend { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; color: var(--dim); }
  .swatch { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; padding: 4px 8px 4px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
  th { color: var(--dim); font-weight: 600; border-bottom: 1px solid var(--border); }
  tbody tr + tr td { border-top: 1px solid var(--grid); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .scroll { overflow: auto; max-height: 260px; }
  .bar-row { display: grid; grid-template-columns: minmax(60px, 28%) 1fr auto; gap: 8px; align-items: center; font-size: 12px; }
  .bar-track { background: var(--grid); border-radius: 3px; height: 10px; }
  .bar-fill { background: var(--s1); border-radius: 3px; height: 10px; }
  .bar-label { color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-value { font-variant-numeric: tabular-nums; }
  .status { display: flex; align-items: center; gap: 8px; }
  .dot { width: 10px; height: 10px; border-radius: 999px; flex: none; }
  .status-headline { font-weight: 600; }
  .status-detail { font-size: 12px; color: var(--dim); }
  .note { font-size: 12px; white-space: pre-wrap; }
  .err { color: var(--crit); font-size: 12px; }
  @media (max-width: 520px) { .grid > .card { grid-column: span 12 !important; } }
</style>
</head>
<body>
<div id="app">
  <div class="head">
    <span class="title" id="title"></span>
    <span class="meta" id="meta"></span>
    <span class="spacer"></span>
    <button class="btn" id="refresh" type="button"></button>
  </div>
  <div class="grid" id="grid"></div>
  <div class="err" id="error" hidden></div>
</div>
<script>
(function () {
  "use strict";

  var appEl = document.getElementById("app");
  var titleEl = document.getElementById("title");
  var metaEl = document.getElementById("meta");
  var gridEl = document.getElementById("grid");
  var errEl = document.getElementById("error");
  var refreshEl = document.getElementById("refresh");

  var payload = null;
  var nextId = 1;
  var pending = {};
  var poller = null;
  var POLL_MS = 60000;
  var SERIES_VARS = ["--s1", "--s2", "--s3", "--s4", "--s5"];
  var MAX_TABLE_ROWS = 100;

  // ── JSON-RPC over postMessage (the extension's bridge) ─────────────────────
  function send(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params) {
    var id = nextId++;
    send({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) { pending[id] = { resolve: resolve, reject: reject }; });
  }
  function notify(method, params) { send({ jsonrpc: "2.0", method: method, params: params || {} }); }

  // ── Formatting (mirrors the former widgets-lit formatValue/formatTime) ─────────
  function trim(v) {
    var rounded = Math.round(v * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }
  function fmt(v) {
    if (typeof v !== "number" || !isFinite(v)) return String(v == null ? "" : v);
    var abs = Math.abs(v);
    if (abs >= 1e9) return trim(v / 1e9) + "B";
    if (abs >= 1e6) return trim(v / 1e6) + "M";
    if (abs >= 1e3) return trim(v / 1e3) + "k";
    if (abs > 0 && abs < 1) return v.toFixed(2);
    return trim(v);
  }
  var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  function fmtTime(iso, spanMs) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    if (spanMs <= 3 * 86400000) {
      return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
    }
    return MONTHS[d.getMonth()] + " " + d.getDate();
  }

  // ── DOM helpers. Every payload value goes in as TEXT, never markup. ────────
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }
  var SVG_NS = "http://www.w3.org/2000/svg";
  function svg(tag, attrs) {
    var n = document.createElementNS(SVG_NS, tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, String(attrs[k]));
    return n;
  }
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888";
  }

  // ── Widget renderers, one per CanonicalDataShape ───────────────────────────
  function renderMetric(d) {
    var box = el("div");
    var line = el("div");
    line.appendChild(el("span", "metric-value", fmt(d.value)));
    if (d.unit) line.appendChild(el("span", "metric-unit", d.unit));
    if (typeof d.deltaPct === "number") {
      var up = d.deltaPct >= 0;
      line.appendChild(el("span", "delta " + (up ? "up" : "down"),
        (up ? "▲ " : "▼ ") + Math.abs(d.deltaPct).toFixed(1) + "%"));
    }
    box.appendChild(line);
    if (d.label) box.appendChild(el("div", "metric-label", d.label));
    return box;
  }

  function renderTimeseries(d) {
    var series = (d.series || []).filter(function (s) { return s && (s.points || []).length > 0; });
    if (series.length === 0) return el("div", "empty", "no points");

    // Series may declare a secondary axis: revenue in millions and orders in
    // dozens on ONE scale flattens the smaller series into the baseline, which is
    // why CanonicalDataShape carries an "axis" field. Scale each axis separately.
    var hasRight = series.some(function (s) { return s.axis === "right"; });
    var W = 600, H = 180, PAD_L = 44, PAD_R = hasRight ? 44 : 10, PAD_T = 10, PAD_B = 22;
    var tMin = Infinity, tMax = -Infinity;
    var extent = { left: { lo: Infinity, hi: -Infinity }, right: { lo: Infinity, hi: -Infinity } };
    series.forEach(function (s) {
      var span = extent[s.axis === "right" ? "right" : "left"];
      s.points.forEach(function (p) {
        var v = Number(p.value);
        if (isFinite(v)) { if (v < span.lo) span.lo = v; if (v > span.hi) span.hi = v; }
        var t = new Date(p.timestamp).getTime();
        if (isFinite(t)) { if (t < tMin) tMin = t; if (t > tMax) tMax = t; }
      });
    });
    if (!isFinite(extent.left.lo) && !isFinite(extent.right.lo)) {
      return el("div", "empty", "no numeric points");
    }
    ["left", "right"].forEach(function (side) {
      var e = extent[side];
      if (!isFinite(e.lo)) { e.lo = 0; e.hi = 1; return; }
      if (e.lo === e.hi) { e.lo -= 1; e.hi += 1; }
      if (e.lo > 0) e.lo = 0; // anchor non-negative data at zero
    });
    var span = tMax - tMin || 1;

    var x = function (t) { return PAD_L + ((t - tMin) / span) * (W - PAD_L - PAD_R); };
    var y = function (v, side) {
      var e = extent[side === "right" ? "right" : "left"];
      return PAD_T + (1 - (v - e.lo) / (e.hi - e.lo)) * (H - PAD_T - PAD_B);
    };

    var root = svg("svg", { viewBox: "0 0 " + W + " " + H, width: "100%", height: "180",
      preserveAspectRatio: "none", role: "img" });

    // Gridlines are the LEFT axis; the right axis gets ticks at the same heights.
    [0, 0.5, 1].forEach(function (f) {
      var value = extent.left.lo + (extent.left.hi - extent.left.lo) * (1 - f);
      var yy = y(value, "left");
      root.appendChild(svg("line", { x1: PAD_L, x2: W - PAD_R, y1: yy, y2: yy,
        stroke: cssVar("--grid"), "stroke-width": 1 }));
      var label = svg("text", { x: PAD_L - 6, y: yy + 3, "text-anchor": "end",
        fill: cssVar("--dim"), "font-size": 9 });
      label.textContent = fmt(value);
      root.appendChild(label);
      if (hasRight) {
        var right = svg("text", { x: W - PAD_R + 6, y: yy + 3, "text-anchor": "start",
          fill: cssVar("--dim"), "font-size": 9, "data-axis": "right" });
        right.textContent = fmt(extent.right.lo + (extent.right.hi - extent.right.lo) * (1 - f));
        root.appendChild(right);
      }
    });

    series.forEach(function (s, i) {
      var pts = s.points
        .map(function (p) { return { t: new Date(p.timestamp).getTime(), v: Number(p.value) }; })
        .filter(function (p) { return isFinite(p.t) && isFinite(p.v); })
        .sort(function (a, b) { return a.t - b.t; });
      if (pts.length === 0) return;
      var dAttr = pts.map(function (p, j) {
        return (j === 0 ? "M" : "L") + x(p.t) + " " + y(p.v, s.axis);
      }).join(" ");
      root.appendChild(svg("path", { d: dAttr, fill: "none",
        stroke: cssVar(SERIES_VARS[i % SERIES_VARS.length]), "stroke-width": 1.75,
        "stroke-linejoin": "round", "stroke-linecap": "round", "vector-effect": "non-scaling-stroke" }));
    });

    // Time axis: first / middle / last
    [tMin, tMin + span / 2, tMax].forEach(function (t, i) {
      var label = svg("text", { x: x(t), y: H - 6, fill: cssVar("--dim"), "font-size": 9,
        "text-anchor": i === 0 ? "start" : i === 2 ? "end" : "middle" });
      label.textContent = fmtTime(new Date(t).toISOString(), span);
      root.appendChild(label);
    });

    var box = el("div");
    box.appendChild(root);
    if (series.length > 1 || series[0].label) {
      var legend = el("div", "legend");
      series.forEach(function (s, i) {
        var item = el("span");
        var sw = el("span", "swatch");
        sw.style.background = cssVar(SERIES_VARS[i % SERIES_VARS.length]);
        item.appendChild(sw);
        // Name the scale a series is drawn against — two axes are unreadable
        // otherwise, since the lines share one plot area.
        var suffix = (s.unit ? " (" + s.unit + ")" : "") + (hasRight && s.axis === "right" ? " ↦ right" : "");
        item.appendChild(document.createTextNode((s.label || "series " + (i + 1)) + suffix));
        legend.appendChild(item);
      });
      box.appendChild(legend);
    }
    return box;
  }

  function renderBars(d) {
    var bars = (d.bars || []).filter(function (b) { return b && isFinite(Number(b.value)); });
    if (bars.length === 0) return el("div", "empty", "no bars");
    var max = bars.reduce(function (m, b) { return Math.max(m, Math.abs(Number(b.value))); }, 0) || 1;
    var box = el("div", "scroll");
    bars.forEach(function (b) {
      var row = el("div", "bar-row");
      row.appendChild(el("span", "bar-label", b.label));
      var track = el("div", "bar-track");
      var fill = el("div", "bar-fill");
      fill.style.width = Math.max(2, (Math.abs(Number(b.value)) / max) * 100) + "%";
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(el("span", "bar-value", fmt(Number(b.value)) + (d.unit ? " " + d.unit : "")));
      box.appendChild(row);
    });
    return box;
  }

  function renderTable(d) {
    // A column is either a bare heading or { label, format } (localization
    // PRD §44); normalize here so the renderer below only ever sees strings.
    var cols = (d.columns || []).map(function (c) {
      return typeof c === "string" ? c : (c && c.label) || "";
    });
    var rows = d.rows || [];
    if (cols.length === 0 || rows.length === 0) return el("div", "empty", "no rows");
    var numeric = cols.map(function (_, i) {
      return rows.every(function (r) { return r[i] == null || typeof r[i] === "number"; });
    });
    var table = el("table");
    var thead = el("thead");
    var htr = el("tr");
    cols.forEach(function (c, i) { htr.appendChild(el("th", numeric[i] ? "num" : null, c)); });
    thead.appendChild(htr);
    table.appendChild(thead);
    var tbody = el("tbody");
    rows.slice(0, MAX_TABLE_ROWS).forEach(function (r) {
      var tr = el("tr");
      cols.forEach(function (_, i) {
        var v = r[i];
        tr.appendChild(el("td", numeric[i] ? "num" : null,
          v == null ? "—" : typeof v === "number" ? fmt(v) : v));
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    var box = el("div", "scroll");
    box.appendChild(table);
    if (rows.length > MAX_TABLE_ROWS) {
      box.appendChild(el("div", "meta", "showing " + MAX_TABLE_ROWS + " of " + rows.length + " rows"));
    }
    return box;
  }

  function renderStatus(d) {
    var box = el("div");
    var line = el("div", "status");
    var dot = el("span", "dot");
    dot.style.background = cssVar(d.level === "critical" ? "--crit" : d.level === "warning" ? "--warn" : "--ok");
    line.appendChild(dot);
    line.appendChild(el("span", "status-headline", d.headline));
    box.appendChild(line);
    if (d.detail) box.appendChild(el("div", "status-detail", d.detail));
    return box;
  }

  function renderData(data) {
    if (!data || typeof data !== "object") return null;
    switch (data.type) {
      case "metric": return renderMetric(data);
      case "timeseries": return renderTimeseries(data);
      case "bars": return renderBars(data);
      case "table": return renderTable(data);
      case "status": return renderStatus(data);
      default: return null;
    }
  }

  function renderWidget(w) {
    var card = el("div", "card");
    card.style.gridColumn = "span " + Math.min(12, Math.max(1, Number(w.span) || 12));
    if (w.title) card.appendChild(el("div", "card-title", w.title));
    var body = el("div", "body");
    var content = w.text != null ? el("div", "note", w.text) : renderData(w.data);
    body.appendChild(content || el("div", "empty", w.unavailable || "no data"));
    card.appendChild(body);
    return card;
  }

  // ── Paint ─────────────────────────────────────────────────────────────────
  // Chrome text arrives WITH the payload, already translated, because this
  // template's body is content-pinned — the server cannot substitute a language
  // into the markup without breaking the pin for every host that prefetched it.
  // The English defaults are the fallback for a payload from an older server.
  function str(key, fallback) {
    return (payload && payload.strings && payload.strings[key]) || fallback;
  }

  function paint() {
    titleEl.textContent = (payload && payload.title) || str("untitled", "genUI dashboard");
    var widgets = (payload && payload.widgets) || [];
    refreshEl.textContent = str("refresh", "Refresh");
    // Pluralisation and the clock format are the server's: it knows the locale and
    // has the CLDR rules, whereas this frame only knows what it was handed.
    metaEl.textContent = widgets.length === 0 ? "" : str("meta", widgets.length + " widgets");

    gridEl.textContent = "";
    if (widgets.length === 0) {
      gridEl.appendChild(el("div", "empty", str("empty", "This dashboard has no widgets.")));
    } else {
      widgets.forEach(function (w) { gridEl.appendChild(renderWidget(w)); });
    }
    reportSize();
  }

  function reportSize() {
    notify("ui/notifications/size-changed", {
      width: appEl.scrollWidth,
      height: appEl.scrollHeight + 8
    });
  }

  function adopt(next) {
    if (!next || typeof next !== "object" || next.kind !== "genui.dashboard") return false;
    payload = next;
    setError(null);
    paint();
    return true;
  }

  function setError(message) {
    errEl.hidden = message == null;
    errEl.textContent = message || "";
  }

  // ── Refresh: the ambient, app-visible re-read (the extension has no push) ──
  function refresh(manual) {
    if (!payload || !payload.token) return;
    refreshEl.disabled = true;
    request("tools/call", {
      name: ${JSON.stringify(DASHBOARD_DATA_TOOL)},
      arguments: { token: payload.token }
    }).then(function (res) {
      if (res && res.isError) throw new Error("refresh rejected");
      adopt(res && res.structuredContent);
    }).catch(function () {
      if (manual) {
        setError(str("refreshFailed", "Could not refresh — the dashboard's data source did not respond."));
      }
    }).then(function () { refreshEl.disabled = false; });
  }

  refreshEl.addEventListener("click", function () { refresh(true); });

  function startPolling() {
    if (poller == null) poller = setInterval(function () { refresh(false); }, POLL_MS);
  }
  function stopPolling() {
    if (poller != null) { clearInterval(poller); poller = null; }
  }

  window.addEventListener("message", function (event) {
    var msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;

    if (msg.id != null && pending[msg.id]) {
      var slot = pending[msg.id];
      delete pending[msg.id];
      if (msg.error) slot.reject(msg.error); else slot.resolve(msg.result);
      return;
    }
    if (msg.method === "ui/notifications/tool-result") {
      var result = (msg.params && msg.params.result) || msg.params || {};
      adopt(result.structuredContent);
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      applyHostContext(msg.params && msg.params.hostContext);
      return;
    }
    if (msg.method === "ui/resource-teardown") {
      stopPolling();
      if (msg.id != null) send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    // A host may liveness-check the view; an unanswered ping reads as a dead app.
    if (msg.method === "ping") {
      if (msg.id != null) send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
  });

  function applyHostContext(ctx) {
    if (!ctx) return;
    if (ctx.theme === "dark" || ctx.theme === "light") {
      document.documentElement.setAttribute("data-theme", ctx.theme);
      if (payload) paint();
    }
  }

  // Default to the OS preference until the host tells us otherwise.
  if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    document.documentElement.setAttribute("data-theme", "dark");
  }

  // EXACTLY the params @modelcontextprotocol/ext-apps' App.connect() sends:
  // { appInfo, appCapabilities, protocolVersion }. The field is appInfo, NOT
  // clientInfo — a host validating the request schema rejects the handshake
  // outright when it is missing, and a rejected handshake looks identical to a
  // template that never rendered.
  request("ui/initialize", {
    appInfo: { name: "genui-dashboard-host", version: "1" },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    protocolVersion: "2026-01-26"
  }).then(function (res) {
    applyHostContext(res && res.hostContext);
    notify("ui/notifications/initialized", {});
    startPolling();
    reportSize();
  }).catch(function () {
    // A host that refuses the handshake still gets a rendered dashboard as soon
    // as the tool result arrives; it just never auto-refreshes.
  });
})();
</script>
</body>
</html>`;

/**
 * The template's content pin — `fnv1a64:<hex16>` over the served body.
 *
 * Deliberately delegates to loom's `hashResourceBody`, the SAME function its MCP
 * ingress applies to a fetched `ui://` resource: a pin is only useful if the
 * value captured here is the value a reader recomputes (ADR 0063 D1). Capture it
 * at review time and pass it to {@link dashboardHostResource} so a template edit
 * that was never reviewed fails loudly instead of shipping silently.
 */
export function dashboardHostPin(template: string = DASHBOARD_HOST_TEMPLATE): string {
  return `fnv1a64:${hashResourceBody({ uri: DASHBOARD_HOST_URI, text: template })}`;
}

/** Raised when the pinned template no longer matches what is about to be served. */
export class TemplateDriftError extends Error {
  readonly expected: string;
  readonly observed: string;
  constructor(expected: string, observed: string) {
    super(
      `genUI dashboard-host template drifted: pinned ${expected}, found ${observed}. A host that prefetched the reviewed template would render different markup; re-pin deliberately.`
    );
    this.name = "TemplateDriftError";
    this.expected = expected;
    this.observed = observed;
  }
}

/** Verify a pin, throwing {@link TemplateDriftError} on mismatch. */
export function verifyDashboardHostPin(
  expected: string,
  template: string = DASHBOARD_HOST_TEMPLATE
): string {
  const observed = dashboardHostPin(template);
  if (observed !== expected) throw new TemplateDriftError(expected, observed);
  return observed;
}
