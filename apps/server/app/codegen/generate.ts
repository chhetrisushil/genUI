import type {
  CanonicalDataShape,
  CodegenFile,
  CodegenResult,
  CodegenTarget,
  ExperienceWire,
} from "@genui/shared";
import {
  flattenWidgets,
  handleOf,
  inReadingOrder,
  isRedacted,
} from "../experience/blueprintWidgets";

// ── Legacy code generation (Flow 2 §3.3) ─────────────────────────────────────
// Deterministically compile a blueprint into standalone frontend code that does
// NOT need the GenUI runtime — for legacy codebases. Two targets:
//   html  — one self-contained file, data snapshot embedded, inline SVG render
//   react — a typed React component tree the owning team drops into their app
// Both embed the point-in-time data snapshot so the output renders immediately.
//
// The input is the Blueprint the dashboard's owner is served (`experienceWire`, compiled for them
// — slice 6.2), never the stored layout: titles are final strings and a cell's place is its
// placement. The output carries the opaque handle a cell reads and the snapshot of its data;
// no tool, provider, parameter or reshape script is in a Blueprint to leak.

/** The part of the wire a generator reads. */
export type CodegenSource = Pick<ExperienceWire, "blueprint"> & { dashboard: { title: string } };

/** One grid cell of the generated page: 0-based x/y, w/h in grid units. */
interface Cell {
  id: string;
  title: string;
  handle: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const DEFAULT_CELL_ROWS = 2;

/**
 * The Blueprint's widgets as absolutely-placed cells. A cell with a grid placement keeps it; a
 * flow cell (a stack/doc view) is stacked below what its section has so far; each section (view)
 * starts below the previous one, so views never overprint each other.
 */
function cellsOf(source: CodegenSource): Cell[] {
  const out: Cell[] = [];
  let base = 0;
  let section = -1;
  let used = 0; // rows the current section occupies so far
  for (const f of inReadingOrder(flattenWidgets(source.blueprint))) {
    if (f.section !== section) {
      base += used;
      used = 0;
      section = f.section;
    }
    const x = Math.min(11, Math.max(0, (f.column ?? 1) - 1));
    const h = f.rowSpan ?? DEFAULT_CELL_ROWS;
    const y = f.row !== undefined ? f.row - 1 : used;
    used = Math.max(used, y + h);
    out.push({
      id: f.widget.id,
      title: isRedacted(f.widget) ? f.widget.id : (f.widget.title ?? f.widget.id),
      handle: handleOf(f.widget) ?? "",
      x,
      y: base + y,
      w: Math.max(1, Math.min(f.span, 12 - x)),
      h,
    });
  }
  return out;
}

export function generateCode(
  source: CodegenSource,
  data: Record<string, CanonicalDataShape>,
  target: CodegenTarget
): CodegenResult {
  // Embed the snapshot of the handles the cells read — a withheld (redacted) widget binds none, so
  // whatever the caller passed for it never reaches the generated file.
  const read = new Set(cellsOf(source).map((c) => c.handle));
  const shown = Object.fromEntries(Object.entries(data).filter(([h]) => read.has(h)));
  return target === "react" ? reactTarget(source, shown) : htmlTarget(source, shown);
}

/** Shared: a compact vanilla-JS renderer for canonical shapes (inline SVG). */
const RENDER_JS = String.raw`
function fmt(v){var a=Math.abs(v);if(a>=1e9)return (v/1e9).toFixed(1)+'B';if(a>=1e6)return (v/1e6).toFixed(1)+'M';if(a>=1e3)return (v/1e3).toFixed(1)+'k';return (Math.round(v*10)/10).toString();}
function el(tag,attrs,kids){var e=document.createElementNS(tag==='svg'||tag==='path'||tag==='line'||tag==='rect'||tag==='text'||tag==='circle'||tag==='g'?'http://www.w3.org/2000/svg':'http://www.w3.org/1999/xhtml',tag);for(var k in (attrs||{}))e.setAttribute(k,attrs[k]);(kids||[]).forEach(function(c){e.appendChild(typeof c==='string'?document.createTextNode(c):c);});return e;}
function lineChart(series){var W=520,H=220,M=40;var pts=series[0].points;var all=series.flatMap(function(s){return s.points.map(function(p){return p.value;});});var min=Math.min.apply(null,all),max=Math.max.apply(null,all);if(min>0)min=0;var sx=function(i){return M+i/(pts.length-1||1)*(W-M-14);};var sy=function(v){return H-M-(v-min)/((max-min)||1)*(H-M-14);};var svg=el('svg',{width:W,height:H,viewBox:'0 0 '+W+' '+H});var colors=['#818cf8','#34d399','#fbbf24','#f472b6'];series.forEach(function(s,si){var d=s.points.map(function(p,i){return (i?'L':'M')+sx(i).toFixed(1)+','+sy(p.value).toFixed(1);}).join('');svg.appendChild(el('path',{d:d,fill:'none',stroke:colors[si%4],'stroke-width':2}));});return svg;}
function bars(shape){var W=520,H=200,M=40;var mx=Math.max.apply(null,shape.bars.map(function(b){return b.value;}));var svg=el('svg',{width:W,height:H,viewBox:'0 0 '+W+' '+H});var bw=(W-M)/shape.bars.length*0.6;shape.bars.forEach(function(b,i){var x=M+((W-M)/shape.bars.length)*i;var h=(b.value/(mx||1))*(H-M-10);svg.appendChild(el('rect',{x:x,y:H-M-h,width:bw,height:h,rx:3,fill:'#818cf8'}));svg.appendChild(el('text',{x:x+bw/2,y:H-M+14,'text-anchor':'middle','font-size':10,fill:'#8b949e'},[b.label.slice(0,6)]));});return svg;}
function widget(shape){if(!shape)return el('div',{class:'muted'},['no data']);
if(shape.type==='timeseries')return lineChart(shape.series);
if(shape.type==='bars')return bars(shape);
if(shape.type==='metric'){var box=el('div',{class:'metric'},[]);box.appendChild(el('div',{class:'big'},[fmt(shape.value)+(shape.unit?' '+shape.unit:'')]));if(shape.label)box.appendChild(el('div',{class:'muted'},[shape.label]));if(shape.deltaPct!=null)box.appendChild(el('div',{class:shape.deltaPct>=0?'up':'down'},[(shape.deltaPct>=0?'▲ ':'▼ ')+Math.abs(shape.deltaPct).toFixed(1)+'%']));return box;}
if(shape.type==='status'){var s=el('div',{class:'status '+shape.level},[]);s.appendChild(el('div',{class:'big2'},[shape.headline]));if(shape.detail)s.appendChild(el('div',{class:'muted'},[shape.detail]));return s;}
if(shape.type==='table'){var t=el('table',{},[]);var thead=el('tr',{},shape.columns.map(function(c){return el('th',{},[typeof c==='string'?c:(c&&c.label)||'']);}));t.appendChild(thead);shape.rows.forEach(function(row){t.appendChild(el('tr',{},row.map(function(c){return el('td',{},[c==null?'—':typeof c==='number'?fmt(c):String(c)]);})));});return t;}
return el('div',{},['?']);}
`.trim();

function htmlTarget(
  source: CodegenSource,
  data: Record<string, CanonicalDataShape>
): CodegenResult {
  const layout = { title: source.dashboard.title, components: cellsOf(source) };
  const cells = layout.components
    .map(
      (c) =>
        `    <section class="cell" style="grid-column:${c.x + 1}/span ${c.w};grid-row:${c.y + 1}/span ${c.h}">
      <h3>${escapeHtml(c.title)}</h3>
      <div class="body" data-handle="${escapeHtml(c.handle)}"></div>
    </section>`
    )
    .join("\n");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(layout.title)}</title>
<style>
  :root{--bg:#0e1116;--panel:#161b22;--border:#30363d;--text:#e6edf3;--dim:#8b949e;--accent:#6366f1}
  body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,system-ui,sans-serif}
  header{padding:16px 24px;border-bottom:1px solid var(--border);font-weight:700}
  .grid{display:grid;grid-template-columns:repeat(12,1fr);grid-auto-rows:76px;gap:12px;padding:18px}
  .cell{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px;overflow:auto}
  h3{margin:0 0 6px;font-size:12px;color:var(--dim);font-weight:600}
  .metric .big{font-size:34px;font-weight:650}
  .status .big2{font-size:15px;font-weight:600}
  .muted{color:var(--dim);font-size:12px}
  .up{color:#4ade80;font-size:12px}.down{color:#f87171;font-size:12px}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th{text-align:left;color:var(--dim);font-size:11px;text-transform:uppercase;border-bottom:1px solid var(--border);padding:4px 8px}
  td{padding:4px 8px;border-bottom:1px solid rgba(139,148,158,.08)}
  .status.critical .big2{color:#f87171}.status.warning .big2{color:#fbbf24}.status.ok .big2{color:#4ade80}
</style>
</head>
<body>
  <header>${escapeHtml(layout.title)}</header>
  <div class="grid">
${cells}
  </div>
<script>
${RENDER_JS}
// Data snapshot captured at generation time — no runtime, no network.
var DATA = ${JSON.stringify(data)};
document.querySelectorAll('[data-handle]').forEach(function(node){
  node.appendChild(widget(DATA[node.getAttribute('data-handle')]));
});
</script>
</body>
</html>
`;

  return {
    target: "html",
    summary: `Self-contained HTML dashboard (${layout.components.length} widgets, data snapshot embedded). Opens with no build step or runtime.`,
    files: [{ path: `${slug(layout.title)}.html`, language: "html", contents: html }],
  };
}

function reactTarget(
  source: CodegenSource,
  data: Record<string, CanonicalDataShape>
): CodegenResult {
  const layout = { title: source.dashboard.title, components: cellsOf(source) };
  const dataFile = `// AUTO-GENERATED by GenUI code generation — point-in-time data snapshot.
// Swap embedded values for a fetch() against your API when wiring live data.
import type { CanonicalDataShape } from "./types";

export const DASHBOARD_DATA: Record<string, CanonicalDataShape> = ${JSON.stringify(data, null, 2)};
`;

  const typesFile = `export type CanonicalDataShape =
  | { type: "timeseries"; series: { label: string; unit?: string; axis?: "left" | "right"; points: { timestamp: string; value: number }[] }[] }
  | { type: "table"; columns: string[]; rows: (string | number | null)[][] }
  | { type: "metric"; value: number; unit?: string; label?: string; deltaPct?: number | null }
  | { type: "bars"; unit?: string; bars: { label: string; value: number }[] }
  | { type: "status"; level: "ok" | "warning" | "critical"; headline: string; detail?: string };
`;

  const componentJsx = layout.components
    .map((c) => {
      const gridStyle = `{{ gridColumn: "${c.x + 1} / span ${c.w}", gridRow: "${c.y + 1} / span ${c.h}" }}`;
      return `      <section className="genui-cell" style=${gridStyle}>
        <h3>${escapeHtml(c.title)}</h3>
        <Widget shape={DASHBOARD_DATA[${JSON.stringify(c.handle)}]} />
      </section>`;
    })
    .join("\n");

  const dashFile = `// AUTO-GENERATED by GenUI code generation.
// A framework-native dashboard for legacy React apps — no GenUI runtime needed.
import React from "react";
import { DASHBOARD_DATA } from "./data";
import { Widget } from "./widgets";
import "./dashboard.css";

export function ${pascal(layout.title)}Dashboard() {
  return (
    <div className="genui-dashboard">
      <header>${escapeHtml(layout.title)}</header>
      <div className="genui-grid">
${componentJsx}
      </div>
    </div>
  );
}
`;

  const widgetsFile = `import React from "react";
import type { CanonicalDataShape } from "./types";

const fmt = (v: number) => {
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(1) + "B";
  if (a >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (a >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return String(Math.round(v * 10) / 10);
};

// Minimal inline-SVG renderers — no chart dependency. Replace with your design
// system's components; the data contract (CanonicalDataShape) stays the same.
export function Widget({ shape }: { shape?: CanonicalDataShape }) {
  if (!shape) return <div className="muted">no data</div>;
  switch (shape.type) {
    case "metric":
      return (
        <div className="metric">
          <div className="big">{fmt(shape.value)}{shape.unit ? " " + shape.unit : ""}</div>
          {shape.label && <div className="muted">{shape.label}</div>}
          {shape.deltaPct != null && (
            <div className={shape.deltaPct >= 0 ? "up" : "down"}>
              {shape.deltaPct >= 0 ? "▲ " : "▼ "}{Math.abs(shape.deltaPct).toFixed(1)}%
            </div>
          )}
        </div>
      );
    case "status":
      return (
        <div className={"status " + shape.level}>
          <div className="big2">{shape.headline}</div>
          {shape.detail && <div className="muted">{shape.detail}</div>}
        </div>
      );
    case "table":
      return (
        <table>
          <thead><tr>{shape.columns.map((c) => typeof c === "string" ? c : c.label).map((c) => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>
            {shape.rows.map((row, i) => (
              <tr key={i}>{row.map((cell, j) => <td key={j}>{cell == null ? "—" : typeof cell === "number" ? fmt(cell) : String(cell)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      );
    case "bars":
      return <BarChart shape={shape} />;
    case "timeseries":
      return <LineChart shape={shape} />;
  }
}

function LineChart({ shape }: { shape: Extract<CanonicalDataShape, { type: "timeseries" }> }) {
  const W = 520, H = 220, M = 40, colors = ["#818cf8", "#34d399", "#fbbf24", "#f472b6"];
  const all = shape.series.flatMap((s) => s.points.map((p) => p.value));
  const min = Math.min(0, ...all), max = Math.max(...all);
  const n = shape.series[0]?.points.length ?? 1;
  const sx = (i: number) => M + (i / (n - 1 || 1)) * (W - M - 14);
  const sy = (v: number) => H - M - ((v - min) / ((max - min) || 1)) * (H - M - 14);
  return (
    <svg width={W} height={H} viewBox={"0 0 " + W + " " + H}>
      {shape.series.map((s, si) => (
        <path key={si} fill="none" stroke={colors[si % 4]} strokeWidth={2}
          d={s.points.map((p, i) => (i ? "L" : "M") + sx(i).toFixed(1) + "," + sy(p.value).toFixed(1)).join("")} />
      ))}
    </svg>
  );
}

function BarChart({ shape }: { shape: Extract<CanonicalDataShape, { type: "bars" }> }) {
  const W = 520, H = 200, M = 40;
  const mx = Math.max(...shape.bars.map((b) => b.value));
  const bw = ((W - M) / shape.bars.length) * 0.6;
  return (
    <svg width={W} height={H} viewBox={"0 0 " + W + " " + H}>
      {shape.bars.map((b, i) => {
        const x = M + ((W - M) / shape.bars.length) * i;
        const h = (b.value / (mx || 1)) * (H - M - 10);
        return <g key={i}>
          <rect x={x} y={H - M - h} width={bw} height={h} rx={3} fill="#818cf8" />
          <text x={x + bw / 2} y={H - M + 14} textAnchor="middle" fontSize={10} fill="#8b949e">{b.label.slice(0, 6)}</text>
        </g>;
      })}
    </svg>
  );
}
`;

  const cssFile = `.genui-dashboard{background:#0e1116;color:#e6edf3;font-family:Inter,system-ui,sans-serif;min-height:100vh}
.genui-dashboard header{padding:16px 24px;border-bottom:1px solid #30363d;font-weight:700}
.genui-grid{display:grid;grid-template-columns:repeat(12,1fr);grid-auto-rows:76px;gap:12px;padding:18px}
.genui-cell{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:10px 12px;overflow:auto}
.genui-cell h3{margin:0 0 6px;font-size:12px;color:#8b949e;font-weight:600}
.metric .big{font-size:34px;font-weight:650}
.status .big2{font-size:15px;font-weight:600}
.muted{color:#8b949e;font-size:12px}.up{color:#4ade80;font-size:12px}.down{color:#f87171;font-size:12px}
.status.critical .big2{color:#f87171}.status.warning .big2{color:#fbbf24}.status.ok .big2{color:#4ade80}
.genui-cell table{width:100%;border-collapse:collapse;font-size:12px}
.genui-cell th{text-align:left;color:#8b949e;font-size:11px;text-transform:uppercase;border-bottom:1px solid #30363d;padding:4px 8px}
.genui-cell td{padding:4px 8px;border-bottom:1px solid rgba(139,148,158,.08)}
`;

  const base = `src/genui/${slug(layout.title)}`;
  return {
    target: "react",
    summary: `React + TypeScript dashboard component (${layout.components.length} widgets) with an embedded data snapshot. Drop into a legacy React app; no GenUI runtime dependency.`,
    files: [
      { path: `${base}/Dashboard.tsx`, language: "tsx", contents: dashFile },
      { path: `${base}/widgets.tsx`, language: "tsx", contents: widgetsFile },
      { path: `${base}/data.ts`, language: "ts", contents: dataFile },
      { path: `${base}/types.ts`, language: "ts", contents: typesFile },
      { path: `${base}/dashboard.css`, language: "css", contents: cssFile },
    ],
  };
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c
  );
}
function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "dashboard"
  );
}
function pascal(s: string): string {
  return (s.match(/[a-z0-9]+/gi) ?? ["Dashboard"])
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("")
    .slice(0, 40);
}

export type { CodegenFile };
