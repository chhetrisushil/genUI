import { type CanonicalDataShape, type TimeseriesSeries, effectiveFormat } from "@genui/shared";
import { LitElement, css, html, nothing, svg } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { describeShape } from "./a11y.js";
import {
  SERIES_COLORS,
  extent,
  linePath,
  linearScale,
  niceTicks,
  padDomain,
  timeTickIndices,
} from "./charts/svg.js";
import { tick as formatTick, measure, timeTick } from "./format.js";
import { dirFor } from "./rtl.js";
import { hideTooltip, showTooltip } from "./tooltip.js";

// Multi-series line chart with optional dual axis (series marked axis:"right"
// scale independently — revenue vs stock units). Hand-rolled SVG inside the
// shadow root; resizes via ResizeObserver; crosshair tooltip on hover.

const M = { top: 12, right: 46, bottom: 22, left: 46 };

@customElement("gx-timeseries")
export class GxTimeseries extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;
  /** The widget's title, for the accessible description (PRD §41). */
  @property() label = "";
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
      margin-inline-end: 4px;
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
    // Pinned to `ltr` inside a mirrored page (PRD §25, behaviour "preserve").
    // The plot's coordinates are its own: a time axis reads left-to-right in data
    // visualisation in every language, and mirroring it would make a rising trend
    // descend — a false statement about the data rather than a translation of it.
    // The frame, title and legend around it are DOM and mirror normally.
    const dir = dirFor(this.tagName);
    if (dir !== undefined) this.setAttribute("dir", dir);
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
    hideTooltip();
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

    const colorFor = (_s: TimeseriesSeries, i: number) => SERIES_COLORS[i % SERIES_COLORS.length];
    const hover = this.hoverIndex;
    // An axis inherits the semantics of the first series drawn against it:
    // ticks on a revenue axis should read as money, not bare numbers.
    const axisFormat = (side: "left" | "right") => {
      const s = series.find((x) => (x.axis ?? "left") === side);
      return s === undefined ? undefined : effectiveFormat(s.format, s.unit);
    };
    const fmtL = axisFormat("left");
    const fmtR = axisFormat("right");

    return html`
      <div class="wrap">
        ${
          series.length > 1
            ? html`<div class="legend">
              ${series.map(
                (s, i) =>
                  html`<span><span class="swatch" style="background:${colorFor(s, i)}"></span>${s.label}${s.axis === "right" ? " (R)" : ""}</span>`
              )}
            </div>`
            : nothing
        }
        <div class="chart">
          <svg
            role="img"
            aria-label=${describeShape(this.data, this.label)}
            width=${w}
            height=${h}
            @pointermove=${(e: PointerEvent) => this.onMove(e, sx, n, series, colorFor, timestamps)}
            @pointerleave=${() => {
              this.hoverIndex = null;
              hideTooltip();
            }}
          >
            <g class="grid">
              ${yTicks.map(
                (t) => svg`<line x1=${M.left} x2=${M.left + innerW} y1=${syL(t)} y2=${syL(t)} />`
              )}
            </g>
            <g class="axis">
              ${yTicks.map(
                (t) =>
                  svg`<text x=${M.left - 6} y=${syL(t) + 3} text-anchor="end">${formatTick(t, fmtL)}</text>`
              )}
              ${yTicksR.map(
                (t) =>
                  svg`<text x=${M.left + innerW + 6} y=${syR(t) + 3} text-anchor="start">${formatTick(t, fmtR)}</text>`
              )}
              ${xTicks.map(
                (i) =>
                  svg`<text x=${sx(i)} y=${M.top + innerH + 14} text-anchor="middle">${timeTick(timestamps[i], spanMs)}</text>`
              )}
            </g>
            ${series.map((s, i) => {
              const sy = s.axis === "right" ? syR : syL;
              const pts = s.points.map((p, j) => ({ x: sx(j), y: sy(p.value) }));
              return svg`<path d=${linePath(pts)} fill="none" stroke=${colorFor(s, i)}
                stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`;
            })}
            ${
              hover !== null && hover < n
                ? svg`
                <line x1=${sx(hover)} x2=${sx(hover)} y1=${M.top} y2=${M.top + innerH}
                  stroke="var(--gx-text-dim, #8b949e)" stroke-dasharray="3,3" stroke-width="1"/>
                ${series.map((s, i) => {
                  const sy = s.axis === "right" ? syR : syL;
                  const p = s.points[hover];
                  return p
                    ? svg`<circle cx=${sx(hover)} cy=${sy(p.value)} r="3.5" fill=${colorFor(s, i)} />`
                    : nothing;
                })}`
                : nothing
            }
          </svg>
        </div>
      </div>
    `;
  }

  private onMove(
    e: PointerEvent,
    sx: (v: number) => number,
    n: number,
    series: TimeseriesSeries[],
    colorFor: (s: TimeseriesSeries, i: number) => string,
    timestamps: string[]
  ): void {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = (x - sx(0)) / (sx(n - 1) - sx(0) || 1);
    const hover = Math.max(0, Math.min(n - 1, Math.round(t * (n - 1))));
    this.hoverIndex = hover;
    // Portal tooltip so it's never clipped by the widget/scroll container.
    const rows = series
      .map(
        (s, i) =>
          `<div style="color:${colorFor(s, i)}">${escapeHtml(s.label)}: ${escapeHtml(measure(s.points[hover]?.value ?? 0, effectiveFormat(s.format, s.unit)))}${effectiveFormat(s.format, s.unit) === undefined && s.unit ? ` ${escapeHtml(s.unit)}` : ""}</div>`
      )
      .join("");
    showTooltip(
      `<div style="margin-bottom:2px;color:var(--gx-text-dim,#8b949e)">${escapeHtml(timeTick(timestamps[hover], 1e12))}</div>${rows}`,
      rect.left + sx(hover),
      rect.top + M.top,
      { html: true }
    );
  }
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c
  );
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-timeseries": GxTimeseries;
  }
}
