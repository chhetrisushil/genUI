// apps/server/app/authoring/preview.ts
import { type CanonicalDataShape, sampleDataFor } from "@genui/shared";
import { type Experience, type ExperienceNode, rebuild } from "@loom-ui/core";
import { widgetEntryFor } from "../compose/catalogue";

// ── The authoring preview's sample data (slice 6.2 / A5) ─────────────────────
// An authoring DRAFT is legitimately unbound, but a WYSIWYG preview of an empty tile teaches an
// author nothing. So the preview compiles a COPY of the version in which every unbound DATA node
// is bound to a synthetic, preview-only handle, and returns a deterministic sample for each one.
//
// The copy is never sealed, stored or hashed, the handle is not a declared provider (nothing can
// hydrate it) and it names no tool: it exists only in this response. A node that IS bound to a
// real handle is left alone; its data comes from `POST …/hydrate`, so the preview never shows a
// fabricated number where a live one is expected.

/** The synthetic handle for a node's sample. No dot: a binding path is `values.<handle>`. */
export const previewHandleOf = (nodeId: string): string => `preview_${nodeId}`;

const SAMPLE_COMPONENT: Readonly<Record<string, string>> = {
  metric: "metric_card",
  timeseries: "timeseries_chart",
  bars: "bar_chart",
  table: "data_table",
  status: "status_card",
};

export interface PreviewBinding {
  /** The version with a synthetic binding on every unbound data node. */
  experience: Experience;
  /** synthetic handle -> a deterministic sample of the shape the node's widget draws. */
  samples: Record<string, CanonicalDataShape>;
}

export function withPreviewBindings(exp: Experience, ownerId: string): PreviewBinding {
  const samples: Record<string, CanonicalDataShape> = {};
  const root = rebuild(exp.root, (n: ExperienceNode) => {
    if (n.kind !== "semantic" || n.binding !== undefined || n.projection !== undefined) return n;
    const entry = widgetEntryFor(ownerId, n.type);
    // A static widget (a note, a form) takes no data; a type the registry does not know cannot
    // be sampled (the compile reports it).
    if (entry === undefined || entry.static === true) return n;
    const handle = previewHandleOf(n.id);
    samples[handle] = sampleDataFor(
      SAMPLE_COMPONENT[entry.canonicalShape] ?? n.type,
      n.label?.fallback ?? ""
    );
    return { ...n, binding: { handle, priority: "P1" as const } };
  });
  return { experience: { ...exp, root }, samples };
}
