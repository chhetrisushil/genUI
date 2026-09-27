import { messageOf } from "@genui/i18n";
import { type CanonicalDataShape, type UIComponent, columnLabel } from "@genui/shared";
import type { HydrationState } from "@genui/ui-sdk";
import { t } from "./i18n.js";

// Pure text rendering of a single widget: (component, hydration state) → a block
// of terminal lines. No ANSI, no I/O — trivially testable and reusable by any
// text surface (terminal, log, CI output). The same CanonicalDataShape vocabulary
// the Lit widgets consume is rendered here as compact text.

const SPARK_TICKS = "▁▂▃▄▅▆▇█";

export function renderShape(component: UIComponent, state: HydrationState): string {
  const title = messageOf(component.title ?? component.id);
  switch (state.status) {
    case "idle":
      return `  ·  ${title}  ${t("(idle)")}`;
    case "loading":
      return `  ⋯  ${title}  ${t("(loading…)")}`;
    case "error":
      return `  ✗  ${title}  — ${state.error}`;
    case "empty":
      // The server's EMPTY: the question has no subject — "No data", never an error.
      return `  ○  ${title}  — ${t("No data")}`;
    case "ready":
      return renderData(title, state.data, state.repaired ?? false);
  }
}

function renderData(title: string, data: CanonicalDataShape, repaired: boolean): string {
  const head = `  ▸ ${title}${repaired ? `  ${t("~repaired")}` : ""}`;
  switch (data.type) {
    case "metric": {
      const unit = data.unit ? ` ${data.unit}` : "";
      const label = data.label ? `  ${data.label}` : "";
      const delta =
        data.deltaPct == null
          ? ""
          : `  ${data.deltaPct >= 0 ? "▲" : "▼"}${Math.abs(data.deltaPct)}%`;
      return `${head}\n      ${fmtNum(data.value)}${unit}${delta}${label}`;
    }
    case "status": {
      const icon = data.level === "ok" ? "✔" : data.level === "warning" ? "⚠" : "✖";
      const detail = data.detail ? ` — ${data.detail}` : "";
      return `${head}\n      ${icon} ${data.headline}${detail}`;
    }
    case "bars": {
      const unit = data.unit ? ` ${data.unit}` : "";
      const max = Math.max(1, ...data.bars.map((b) => Math.abs(b.value)));
      const lines = data.bars.map((b) => {
        const filled = Math.round((Math.abs(b.value) / max) * 20);
        const bar = "█".repeat(filled) + "·".repeat(20 - filled);
        return `      ${pad(b.label, 12)} ${bar} ${fmtNum(b.value)}${unit}`;
      });
      return [head, ...lines].join("\n");
    }
    case "timeseries": {
      const lines = data.series.map((s) => {
        const values = s.points.map((p) => p.value);
        const last = values.length > 0 ? values[values.length - 1]! : 0;
        const unit = s.unit ? ` ${s.unit}` : "";
        return `      ${pad(s.label, 12)} ${sparkline(values)}  ${fmtNum(last)}${unit}`;
      });
      return [head, ...lines].join("\n");
    }
    case "table": {
      const header = `      ${data.columns.map(columnLabel).join(" | ")}`;
      const rows = data.rows
        .slice(0, 5)
        .map((r) => `      ${r.map((c) => (c === null ? "—" : String(c))).join(" | ")}`);
      const more = data.rows.length > 5 ? [`      … ${data.rows.length - 5} more row(s)`] : [];
      return [head, header, ...rows, ...more].join("\n");
    }
  }
}

function sparkline(values: number[]): string {
  if (values.length === 0) return "—";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  return values
    .map((v) => {
      const idx = Math.min(
        SPARK_TICKS.length - 1,
        Math.floor(((v - min) / span) * (SPARK_TICKS.length - 1))
      );
      return SPARK_TICKS[idx];
    })
    .join("");
}

function fmtNum(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function pad(s: string, width: number): string {
  return s.length >= width ? s.slice(0, width) : s.padEnd(width);
}
