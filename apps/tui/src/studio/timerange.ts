import type { TimeRange, TimeRangePreset } from "@genui/shared";

export const PRESETS: TimeRangePreset[] = ["24h", "7d", "30d", "90d", "12m"];

/** The active preset for a range, or undefined when it's a custom from/to window. */
export function activePreset(current: TimeRange | undefined): TimeRangePreset | undefined {
  return current?.from ? undefined : current?.preset;
}

/** Cycle to the next preset window (wraps). Custom ranges snap to the first preset. */
export function cyclePreset(current: TimeRange | undefined): TimeRange {
  const preset = activePreset(current);
  const i = preset ? PRESETS.indexOf(preset) : -1;
  return { preset: PRESETS[(i + 1) % PRESETS.length]! };
}
