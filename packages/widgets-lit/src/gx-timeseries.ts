import { LitElement, css, html, nothing, svg } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { CanonicalDataShape, TimeseriesSeries } from "@genui/shared";
import {
  SERIES_COLORS,
  extent,
  formatTime,
  formatValue,
  linePath,
  linearScale,
  niceTicks,
  padDomain,
  timeTickIndices,
} from "./charts/svg.js";

// Multi-series line chart with optional dual axis (series marked axis:"right"
// scale independently — revenue vs stock units). Hand-rolled SVG inside the
// shadow root; resizes via ResizeObserver; crosshair tooltip on hover.

const M = { top: 12, right: 46, bottom: 22, left: 46 };

@customElement("gx-timeseries")
export class GxTimeseries extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;
  @state() private width = 480;
  @state() private height = 240;
  @state() private hoverIndex: number | null = null;

  private ro?: ResizeObserver;

  static styles = css`
    :host {
      display: block;
      height: 100%;
      min-height: 0;
    }
    svg {
      display: block;
    }
    .axis text {
      fill: var(--gx-text-dim, #8b949e);
      font-size: 10px;
      font-family: inherit;
    }
    .grid line {
      stroke: var(--gx-grid, rgba(139, 148, 158, 0.15));
    }
    .tooltip {
      position: absolute;
      pointer-events: none;
      background: var(--gx-panel, #1c2128);
      border: 1px solid var(--gx-border, #30363d);
      border-radius: 6px;
      padding: 6px 8px;
      font-size: 11px;
      color: var(--gx-text, #e6edf3);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
      z-index: 5;
      white-space: nowrap;
    }
    .legend {
      display: flex;
      gap: 12px;
      padding: 0 4px 2px;
      font-size: 11px;
      color: var(--gx-text-dim, #8b949e);
      flex-wrap: wrap;
    }
    .swatch {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 2px;
      margin-right: 4px;
    }
    .wrap {
      position: relative;
      height: 100%;
      display: flex;
      flex-direction: column;
    }
    .chart {
      flex: 1;
      min-height: 0;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this.ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) {
        this.width = rect.width;
        this.height = Math.max(rect.height, 120);
      }
    });
    this.ro.observe(this);
  }

  disconnectedCallback(): void {
    this.ro?.disconnect();
    super.disconnectedCallback();
  }

  render() {
    if (this.data?.type !== "timeseries" || this.data.series.length === 0) return nothing;
    const series = this.data.series;
    const left = series.filter((s) => s.axis !== "right");
    const right = series.filter((s) => s.axis === "right");
    const timestamps = series[0].points.map((p) => p.timestamp);
    const n = timestamps.length;
    if (n === 0) return nothing;

    const w = this.width;
    const h = Math.max(this.height - (series.length > 1 ? 22 : 0), 100);
    const innerW = w - M.left - (right.length > 0 ? M.right : 14);
    const innerH = h - M.top - M.bottom;
    const sx = linearScale([0, n - 1], [M.left, M.left + innerW]);

    const leftDomain = padDomain(extent(left.flatMap((s) => s.points.map((p) => p.value))));
    const rightDomain = padDomain(extent(right.flatMap((s) => s.points.map((p) => p.value))));
    const syL = linearScale(leftDomain, [M.top + innerH, M.top]);
    const syR = linearScale(rightDomain, [M.top + innerH, M.top]);

    const spanMs =
      new Date(timestamps[n - 1]).getTime() - new Date(timestamps[0]).getTime() || 86400000;
    const xTicks = timeTickIndices(n, Math.max(3, Math.min(6, Math.floor(innerW / 80))));
    const yTicks = niceTicks(leftDomain[0], leftDomain[1], 4);
    const yTicksR = right.length > 0 ? niceTicks(rightDomain[0], rightDomain[1], 4) : [];

    const colorFor = (s: TimeseriesSeries, i: number) => SERIES_COLORS[i % SERIES_COLORS.length];
    const hover = this.hoverIndex;

    return html`
      <div class="wrap">
        ${series.length > 1
          ? html`<div class="legend">
              ${series.map(
                (s, i) =>
                  html`<span><span class="swatch" style="background:${colorFor(s, i)}"></span>${s.label}${s.axis === "right" ? " (R)" : ""}</span>`
              )}
            </div>`
          : nothing}
        <div class="chart">
          <svg
            width=${w}
            height=${h}
            @pointermove=${(e: PointerEvent) => this.onMove(e, sx, n)}
            @pointerleave=${() => {
              this.hoverIndex = null;
            }}
          >
            <g class="grid">
              ${yTicks.map(
                (t) => svg`<line x1=${M.left} x2=${M.left + innerW} y1=${syL(t)} y2=${syL(t)} />`
              )}
            </g>
            <g class="axis">
              ${yTicks.map(
                (t) => svg`<text x=${M.left - 6} y=${syL(t) + 3} text-anchor="end">${formatValue(t)}</text>`
              )}
              ${yTicksR.map(
                (t) =>
                  svg`<text x=${M.left + innerW + 6} y=${syR(t) + 3} text-anchor="start">${formatValue(t)}</text>`
              )}
              ${xTicks.map(
                (i) =>
                  svg`<text x=${sx(i)} y=${M.top + innerH + 14} text-anchor="middle">${formatTime(timestamps[i], spanMs)}</text>`
              )}
            </g>
            ${series.map((s, i) => {
              const sy = s.axis === "right" ? syR : syL;
              const pts = s.points.map((p, j) => ({ x: sx(j), y: sy(p.value) }));
              return svg`<path d=${linePath(pts)} fill="none" stroke=${colorFor(s, i)}
                stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`;
            })}
            ${hover !== null && hover < n
              ? svg`
                <line x1=${sx(hover)} x2=${sx(hover)} y1=${M.top} y2=${M.top + innerH}
                  stroke="var(--gx-text-dim, #8b949e)" stroke-dasharray="3,3" stroke-width="1"/>
                ${series.map((s, i) => {
                  const sy = s.axis === "right" ? syR : syL;
                  const p = s.points[hover];
                  return p ? svg`<circle cx=${sx(hover)} cy=${sy(p.value)} r="3.5" fill=${colorFor(s, i)} />` : nothing;
                })}`
              : nothing}
          </svg>
          ${hover !== null && hover < n
            ? html`<div
                class="tooltip"
                style="left:${Math.min(sx(hover) + 10, w - 150)}px; top:${M.top}px"
              >
                <div>${formatTime(timestamps[hover], 1e12)}</div>
                ${series.map(
                  (s, i) =>
                    html`<div style="color:${colorFor(s, i)}">
                      ${s.label}: ${formatValue(s.points[hover]?.value ?? 0)}${s.unit ? ` ${s.unit}` : ""}
                    </div>`
                )}
              </div>`
            : nothing}
        </div>
      </div>
    `;
  }

  private onMove(e: PointerEvent, sx: (v: number) => number, n: number): void {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = (x - sx(0)) / (sx(n - 1) - sx(0) || 1);
    this.hoverIndex = Math.max(0, Math.min(n - 1, Math.round(t * (n - 1))));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-timeseries": GxTimeseries;
  }
}
