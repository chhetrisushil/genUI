// Terminal palette, mirroring the web studio's --gx-* custom properties so the
// two surfaces read as one product. Values are hex (Ink/chalk render truecolor
// where the terminal supports it, and degrade to the nearest ANSI color).

export const theme = {
  accent: "#6366f1", // indigo — focus, PRIMARY, active
  text: "#e6edf3",
  dim: "#8b949e",
  border: "#30363d",
  ok: "#34d399",
  warning: "#fbbf24",
  critical: "#f87171",
  /** Series colors for multi-series timeseries (matches widgets-lit SERIES_COLORS intent). */
  series: ["#6366f1", "#34d399", "#fbbf24", "#f87171", "#22d3ee", "#a78bfa"],
} as const;

/** Status level → color. */
export function levelColor(level: "ok" | "warning" | "critical"): string {
  return level === "ok" ? theme.ok : level === "warning" ? theme.warning : theme.critical;
}
