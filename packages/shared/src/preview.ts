/**
 * Deterministic sample data for the authoring LIVE PREVIEW. Authoring blueprints
 * are typically UNBOUND (ingestion mints widgets with semantic labels but no data
 * providers), so a WYSIWYG preview needs representative payloads. These are a pure
 * function of (component type, label): stable across renders, varied across
 * widgets, and never a network call — the preview updates instantly as you edit.
 *
 * When a widget IS bound to a real provider, a server `executeBlueprint` (design
 * §5) can replace this source with hydrated data; the canvas takes whatever
 * `CanonicalDataShape` it is given, so that swap is transparent.
 */
import type { CanonicalDataShape, SemanticFormat } from "./data.js";

/** A tiny deterministic PRNG seeded from a string (mulberry32 over an FNV-1a hash). */
function seededRandom(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619);
  }
  return () => {
    h |= 0;
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CATEGORIES = ["NA", "EMEA", "APAC", "LATAM", "Other"];

// Sample money is US dollars — a property of this fabricated DATA, not of the
// reader. A German preview shows the same dollars with German grouping, which
// is the behaviour we want to be previewing (localization PRD §24).
const MONEY: SemanticFormat = { semanticType: "currency", currency: "USD" };

function looksMonetary(label: string): boolean {
  return /revenue|sales|\$|cost|price|amount|value|gmv|arr|mrr/i.test(label);
}
function looksPercent(label: string): boolean {
  return /rate|percent|%|margin|ratio|conversion|uptime|availability/i.test(label);
}

/** Representative `CanonicalDataShape` for a widget, from its component and label. */
export function sampleDataFor(component: string, label = ""): CanonicalDataShape {
  const rng = seededRandom(`${component}:${label}`);
  const pick = (min: number, max: number) => Math.round(min + rng() * (max - min));

  switch (component) {
    case "timeseries_chart": {
      let v = pick(40, 90);
      const points = MONTHS.map((_m, i) => {
        v = Math.max(5, v + pick(-12, 16));
        return { timestamp: `2026-${String(i + 1).padStart(2, "0")}-01T00:00:00Z`, value: v };
      });
      return {
        type: "timeseries",
        series: [
          { label: label || "Trend", ...(looksMonetary(label) && { format: MONEY }), points },
        ],
      };
    }
    case "bar_chart": {
      const n = pick(4, 5);
      const bars = CATEGORIES.slice(0, n).map((c) => ({ label: c, value: pick(120, 980) }));
      return { type: "bars", ...(looksMonetary(label) && { format: MONEY }), bars };
    }
    case "data_table": {
      const columns = [
        "Item",
        "Region",
        looksMonetary(label)
          ? { label: "Revenue", format: MONEY }
          : { label: "Count", format: { semanticType: "integer" as const } },
        "Status",
      ];
      const rows = Array.from({ length: 5 }, () => [
        `SKU-${1000 + pick(0, 8999)}`,
        CATEGORIES[pick(0, 3)],
        pick(50, 9800),
        (["OK", "Low", "Reorder"] as const)[pick(0, 2)],
      ]);
      return { type: "table", columns, rows };
    }
    case "status_card": {
      const level = (["ok", "warning", "critical"] as const)[pick(0, 2)];
      const headline =
        level === "ok"
          ? "All systems nominal"
          : level === "warning"
            ? "Attention needed"
            : "Action required";
      return { type: "status", level, headline, detail: label || undefined };
    }
    default: {
      // metric_card and any unknown card-like type.
      const percent = looksPercent(label);
      const value = percent ? pick(60, 99) : pick(1200, 98000);
      return {
        type: "metric",
        value,
        format: percent ? { semanticType: "percentage" } : looksMonetary(label) ? MONEY : undefined,
        label: label || "Metric",
        deltaPct: pick(-18, 24),
      };
    }
  }
}
