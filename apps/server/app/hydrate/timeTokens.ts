// ── Relative-time tokens and bucket size (re-homed from compose/manifest.ts, 6.3 D1c) ────────
// Pure helpers the hydrate path, the agent loop and the argument resolver share.

const TIME_TOKEN = /^\$now(?:-(\d+)([hdw]))?$/;

/** Resolve "$now-7d" style tokens against the current clock. */
export function resolveTimeToken(value: unknown, now: Date): unknown {
  if (typeof value !== "string") return value;
  const m = TIME_TOKEN.exec(value);
  if (!m) return value;
  if (m[1] === undefined) return now.toISOString();
  const n = Number(m[1]);
  const unitMs = m[2] === "h" ? 3600000 : m[2] === "d" ? 86400000 : 604800000;
  return new Date(now.getTime() - n * unitMs).toISOString();
}

/** Bucket size that keeps a time-series readable for a given span, within the
 * tools' granularity enum (hour|day|week) — matches the composer's own heuristic
 * (hour ≤3d, day ≤90d, week beyond). Applied only when the picker overrode the
 * window, so a 12-month view isn't 365 daily points and a 24h view gains hourly
 * detail. */
export function adaptiveGranularity(fromIso: string, toIso: string): "hour" | "day" | "week" {
  const spanDays = (Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000;
  if (spanDays <= 3) return "hour";
  if (spanDays <= 90) return "day";
  return "week";
}
