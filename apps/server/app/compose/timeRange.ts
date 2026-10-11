import type { PlanTimeRange, PlanTimeRangePreset } from "../planner/plan";

// ── Time-range resolution (picker → hydration override) ──────────────────────
// A dashboard's widgets bake relative time tokens ("$now-7d" … "$now") into
// their params. The time-range picker lets a viewer override that window for the
// whole dashboard; here we resolve a picked PlanTimeRange into concrete ISO
// instants, and derive a sensible default window from a generated manifest.

export const PRESET_DAYS: Record<PlanTimeRangePreset, number> = {
  "24h": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
  "12m": 365,
};

const DAY_MS = 86_400_000;

/** Resolve a picked PlanTimeRange into { fromIso, toIso }; undefined when empty. */
export function resolveRange(
  tr: PlanTimeRange | undefined,
  now: Date
): { fromIso: string; toIso: string } | undefined {
  if (!tr) return undefined;
  // Explicit custom range wins; require both ends.
  if (tr.from && tr.to) return { fromIso: tr.from, toIso: tr.to };
  if (tr.preset) {
    const days = PRESET_DAYS[tr.preset] ?? 30;
    return {
      fromIso: new Date(now.getTime() - days * DAY_MS).toISOString(),
      toIso: now.toISOString(),
    };
  }
  return undefined;
}

/** The smallest preset that fully covers `days` (so the default never hides
 * data a widget was generated to show). */
export function presetForDays(days: number): PlanTimeRangePreset {
  if (days <= 1) return "24h";
  if (days <= 7) return "7d";
  if (days <= 30) return "30d";
  if (days <= 90) return "90d";
  return "12m";
}

/** Derive the dashboard's default window from its manifest's time tokens: the
 * widest past-offset among "$now-Nx" params, mapped to the covering preset.
 * Returns undefined when no widget is time-bound (⇒ no picker is shown). */
export function deriveDefaultRange(
  nodes: { params: Record<string, unknown> }[]
): PlanTimeRange | undefined {
  let maxDays = 0;
  let found = false;
  const scan = (v: unknown): void => {
    if (typeof v === "string") {
      const m = /^\$now-(\d+)([hdw])$/.exec(v);
      if (m) {
        found = true;
        const n = Number(m[1]);
        const days = m[2] === "h" ? n / 24 : m[2] === "w" ? n * 7 : n;
        if (days > maxDays) maxDays = days;
      }
    } else if (Array.isArray(v)) {
      v.forEach(scan);
    } else if (v !== null && typeof v === "object") {
      Object.values(v).forEach(scan);
    }
  };
  for (const node of nodes) scan(node.params);
  return found ? { preset: presetForDays(maxDays) } : undefined;
}
